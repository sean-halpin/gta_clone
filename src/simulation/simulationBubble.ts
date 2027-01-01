/**
 * Reusable Simulation Bubble scheduler and distance-tier lifecycle manager.
 *
 * Centralises distance thresholds, hysteresis, update-frequency scheduling,
 * culling, and lifecycle callbacks so environmental movement, future
 * pedestrians, traffic, particles, and spatial audio share one convention.
 *
 * Tiers:
 *  - `near`    (0 – nearRadiusM)          : full-detail animation, every frame.
 *  - `mid`     (nearRadiusM – midRadiusM) : simplified animation, reduced Hz.
 *  - `far`     (midRadiusM – farRadiusM)  : cheap shader effects / impostors.
 *  - `dormant` (farRadiusM+)              : no active simulation.
 *
 * Pure module (zero Three.js dependency) and allocation-free inside `update()`.
 */

export type SimulationTier = 'near' | 'mid' | 'far' | 'dormant';

export const SIMULATION_TIER_ORDER: Record<SimulationTier, number> = {
  near: 0,
  mid: 1,
  far: 2,
  dormant: 3,
};

export interface SimulationBubbleConfig {
  /** Outer radius (m) of full-detail Near tier. Default: 30m. */
  nearRadiusM: number;
  /** Outer radius (m) of simplified Mid tier. Default: 100m. */
  midRadiusM: number;
  /** Outer radius (m) of cheap shader/impostor Far tier. Default: 300m. */
  farRadiusM: number;
  /** Distance hysteresis band (m) applied symmetrically around each boundary. Default: 5m. */
  hysteresisM: number;
  /** Update interval (s) for Near tier (0 = every frame). Default: 0. */
  nearIntervalSec: number;
  /** Update interval (s) for Mid tier. Default: 0.05 (~20 Hz). */
  midIntervalSec: number;
  /** Update interval (s) for Far tier. Default: 0.25 (~4 Hz). */
  farIntervalSec: number;
}

export const DEFAULT_SIMULATION_BUBBLE_CONFIG: SimulationBubbleConfig = {
  nearRadiusM: 30,
  midRadiusM: 100,
  farRadiusM: 300,
  hysteresisM: 5,
  nearIntervalSec: 0,
  midIntervalSec: 0.05,
  farIntervalSec: 0.25,
};

export interface SimulationBubbleCounts {
  total: number;
  near: number;
  mid: number;
  far: number;
  dormant: number;
  dueThisFrame: number;
}

export interface SimulationEntityState {
  readonly id: string;
  x: number;
  y: number;
  z: number;
  /** Optional bounding radius (m) subtracted from center distance. */
  radius: number;
  tier: SimulationTier;
  distanceM: number;
  /** True on frames when this entity is scheduled to update. */
  due: boolean;
  /** Seconds elapsed since the entity last received a scheduled update. */
  elapsedSinceUpdate: number;
  /** Monotonic accumulator used for staggered Mid/Far scheduling. */
  nextUpdateAt: number;
  /** True while the entity has entered active simulation (tier !== 'dormant'). */
  active: boolean;
  /** Optional opaque user payload (e.g. chunk key, pool slot, emitter handle). */
  userData: unknown;
}

export interface SimulationBubbleCallbacks {
  /** Fired whenever an entity moves between tiers (after hysteresis). */
  onTierChange?: (entity: SimulationEntityState, prevTier: SimulationTier, nextTier: SimulationTier) => void;
  /** Fired when an entity transitions out of `dormant` into `far`/`mid`/`near`. */
  onActivate?: (entity: SimulationEntityState) => void;
  /** Fired when an entity transitions into `dormant`. */
  onDeactivate?: (entity: SimulationEntityState) => void;
  /** Fired on frames when a non-dormant entity is scheduled to tick. */
  onUpdate?: (entity: SimulationEntityState, stepDt: number) => void;
}

/**
 * Computes the next tier for an entity given its previous tier and current
 * effective distance, applying symmetric hysteresis around each boundary so
 * stationary or slowly moving cameras never cause tier oscillation.
 */
export function classifySimulationTierWithHysteresis(
  distanceM: number,
  prevTier: SimulationTier,
  cfg: SimulationBubbleConfig,
): SimulationTier {
  const h = Math.max(0, cfg.hysteresisM);
  const nearR = Math.max(0, cfg.nearRadiusM);
  const midR = Math.max(nearR + h * 0.5, cfg.midRadiusM);
  const farR = Math.max(midR + h * 0.5, cfg.farRadiusM);

  const prevOrder = SIMULATION_TIER_ORDER[prevTier];

  // Evaluate boundaries outward -> inward using hysteresis biased against flipping back.
  const nearExit = nearR + (prevOrder === 0 ? h : -h);
  if (distanceM <= Math.max(0, nearExit)) {
    return 'near';
  }

  const midExit = midR + (prevOrder <= 1 ? h : -h);
  if (distanceM <= Math.max(0, midExit)) {
    return 'mid';
  }

  const farExit = farR + (prevOrder <= 2 ? h : -h);
  if (distanceM <= Math.max(0, farExit)) {
    return 'far';
  }

  return 'dormant';
}

/** Returns a smooth [0..1] animation detail weight matching the Simulation Bubble radii. */
export function computeSimulationDetailWeight(
  distanceM: number,
  cfg: SimulationBubbleConfig,
): number {
  const farR = Math.max(1, cfg.farRadiusM);
  if (distanceM >= farR) return 0;
  const nearR = Math.max(0, cfg.nearRadiusM);
  if (distanceM <= nearR) return 1;
  const t = (distanceM - nearR) / Math.max(1, farR - nearR);
  // Smoothstep falloff: full near, gentle taper across mid/far.
  return 1 - t * t * (3 - 2 * t);
}

/** Deterministic small hash in [0, 1) for staggering initial update phases. */
function hashId(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 0x100000000;
}

export class SimulationBubbleManager {
  private readonly config: SimulationBubbleConfig;
  private readonly callbacks: SimulationBubbleCallbacks;
  private readonly entities: SimulationEntityState[] = [];
  private readonly indexById = new Map<string, number>();
  private readonly counts: SimulationBubbleCounts = {
    total: 0,
    near: 0,
    mid: 0,
    far: 0,
    dormant: 0,
    dueThisFrame: 0,
  };
  private clockSec = 0;

  constructor(
    config: Partial<SimulationBubbleConfig> = {},
    callbacks: SimulationBubbleCallbacks = {},
  ) {
    this.config = { ...DEFAULT_SIMULATION_BUBBLE_CONFIG, ...config };
    this.callbacks = callbacks;
  }

  getConfig(): Readonly<SimulationBubbleConfig> {
    return this.config;
  }

  setConfig(partial: Partial<SimulationBubbleConfig>): void {
    Object.assign(this.config, partial);
    // Keep radii monotonically ordered.
    this.config.nearRadiusM = Math.max(0, this.config.nearRadiusM);
    this.config.midRadiusM = Math.max(this.config.nearRadiusM + 1, this.config.midRadiusM);
    this.config.farRadiusM = Math.max(this.config.midRadiusM + 1, this.config.farRadiusM);
    this.config.hysteresisM = Math.max(0, this.config.hysteresisM);
    this.config.nearIntervalSec = Math.max(0, this.config.nearIntervalSec);
    this.config.midIntervalSec = Math.max(0, this.config.midIntervalSec);
    this.config.farIntervalSec = Math.max(0, this.config.farIntervalSec);
  }

  getCounts(): Readonly<SimulationBubbleCounts> {
    return this.counts;
  }

  getEntity(id: string): SimulationEntityState | undefined {
    const idx = this.indexById.get(id);
    return idx === undefined ? undefined : this.entities[idx];
  }

  size(): number {
    return this.entities.length;
  }

  register(
    id: string,
    x: number,
    y: number,
    z: number,
    radius = 0,
    userData: unknown = null,
    initialTier: SimulationTier = 'dormant',
  ): SimulationEntityState {
    const existingIdx = this.indexById.get(id);
    if (existingIdx !== undefined) {
      const existing = this.entities[existingIdx];
      existing.x = x;
      existing.y = y;
      existing.z = z;
      existing.radius = Math.max(0, radius);
      existing.userData = userData;
      return existing;
    }
    const entity: SimulationEntityState = {
      id,
      x,
      y,
      z,
      radius: Math.max(0, radius),
      tier: initialTier,
      distanceM: Infinity,
      due: false,
      elapsedSinceUpdate: 0,
      // Stagger initial schedule using deterministic hash so Mid/Far ticks spread across frames.
      nextUpdateAt: this.clockSec + hashId(id) * this.config.midIntervalSec,
      active: initialTier !== 'dormant',
      userData,
    };
    this.indexById.set(id, this.entities.length);
    this.entities.push(entity);
    this.counts.total = this.entities.length;
    return entity;
  }

  unregister(id: string): boolean {
    const idx = this.indexById.get(id);
    if (idx === undefined) return false;
    const removed = this.entities[idx];
    if (removed.active && this.callbacks.onDeactivate) {
      removed.active = false;
      this.callbacks.onDeactivate(removed);
    }
    // Swap-remove for O(1) deletion without shifting the array.
    const lastIdx = this.entities.length - 1;
    if (idx !== lastIdx) {
      const moved = this.entities[lastIdx];
      this.entities[idx] = moved;
      this.indexById.set(moved.id, idx);
    }
    this.entities.pop();
    this.indexById.delete(id);
    this.counts.total = this.entities.length;
    return true;
  }

  clear(): void {
    if (this.callbacks.onDeactivate) {
      for (let i = 0; i < this.entities.length; i++) {
        const entity = this.entities[i];
        if (entity.active) {
          entity.active = false;
          this.callbacks.onDeactivate(entity);
        }
      }
    }
    this.entities.length = 0;
    this.indexById.clear();
    this.counts.total = 0;
    this.counts.near = 0;
    this.counts.mid = 0;
    this.counts.far = 0;
    this.counts.dormant = 0;
    this.counts.dueThisFrame = 0;
  }

  private getIntervalForTier(tier: SimulationTier): number {
    switch (tier) {
      case 'near':
        return this.config.nearIntervalSec;
      case 'mid':
        return this.config.midIntervalSec;
      case 'far':
        return this.config.farIntervalSec;
      default:
        return Infinity;
    }
  }

  /**
   * Evaluates all registered entities against `(camX, camY, camZ)`.
   * Zero heap allocations inside this hot loop.
   */
  update(camX: number, camY: number, camZ: number, dtSec: number): Readonly<SimulationBubbleCounts> {
    const dt = Math.max(0, dtSec);
    this.clockSec += dt;

    let near = 0;
    let mid = 0;
    let far = 0;
    let dormant = 0;
    let dueThisFrame = 0;

    const cfg = this.config;
    const entities = this.entities;
    const onTierChange = this.callbacks.onTierChange;
    const onActivate = this.callbacks.onActivate;
    const onDeactivate = this.callbacks.onDeactivate;
    const onUpdate = this.callbacks.onUpdate;
    const now = this.clockSec;

    for (let i = 0; i < entities.length; i++) {
      const entity = entities[i];
      const dx = entity.x - camX;
      const dy = entity.y - camY;
      const dz = entity.z - camZ;
      const rawDist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const effectiveDist = Math.max(0, rawDist - entity.radius);
      entity.distanceM = effectiveDist;

      const prevTier = entity.tier;
      const nextTier = classifySimulationTierWithHysteresis(effectiveDist, prevTier, cfg);
      if (nextTier !== prevTier) {
        entity.tier = nextTier;
        if (prevTier === 'dormant' && nextTier !== 'dormant') {
          entity.active = true;
          entity.nextUpdateAt = now;
          entity.elapsedSinceUpdate = 0;
          if (onActivate) onActivate(entity);
        } else if (prevTier !== 'dormant' && nextTier === 'dormant') {
          entity.active = false;
          entity.due = false;
          if (onDeactivate) onDeactivate(entity);
        } else {
          // Tier stepped between active bands: adjust next schedule without starving.
          const interval = this.getIntervalForTier(nextTier);
          if (entity.nextUpdateAt > now + interval) {
            entity.nextUpdateAt = now + interval;
          }
        }
        if (onTierChange) onTierChange(entity, prevTier, nextTier);
      }

      entity.elapsedSinceUpdate += dt;

      if (nextTier === 'near') {
        near += 1;
      } else if (nextTier === 'mid') {
        mid += 1;
      } else if (nextTier === 'far') {
        far += 1;
      } else {
        dormant += 1;
        entity.due = false;
        continue;
      }

      const interval = this.getIntervalForTier(nextTier);
      if (interval <= 0 || now >= entity.nextUpdateAt) {
        entity.due = true;
        dueThisFrame += 1;
        const stepDt = entity.elapsedSinceUpdate;
        entity.elapsedSinceUpdate = 0;
        entity.nextUpdateAt = interval <= 0 ? now : now + interval;
        if (onUpdate) onUpdate(entity, stepDt);
      } else {
        entity.due = false;
      }
    }

    this.counts.total = entities.length;
    this.counts.near = near;
    this.counts.mid = mid;
    this.counts.far = far;
    this.counts.dormant = dormant;
    this.counts.dueThisFrame = dueThisFrame;
    return this.counts;
  }
}
