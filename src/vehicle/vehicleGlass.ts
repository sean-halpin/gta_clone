import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { SPORT_COUPE_PART } from '../world/sportCoupe';
import type { CarSoftBody } from './carSoftBody';

export interface GlassPaneCollapsePart {
  geometry: THREE.BufferGeometry;
  vertexIndices: number[];
}

export interface GlassPaneTemplate {
  id: string;
  bounds: THREE.Box3;
  center: [number, number, number];
  halfExtents: [number, number, number];
  /** Player panes hide their dedicated transparent mesh; procedural parked panes collapse vertices. */
  mesh?: THREE.Object3D;
  collapseParts?: GlassPaneCollapsePart[];
  /** Owning detachable part (door glass) so detachment can skip already-smashed glass. */
  partId?: string;
}

export interface GlassSmashEvent {
  paneId: string;
  /** Visual mesh-local center of the smashed pane. */
  center: [number, number, number];
  halfExtents: [number, number, number];
  partId?: string;
  /** 0..1 smash strength for audio/visual scaling. */
  strength?: number;
}

interface GlassPaneRuntime {
  id: string;
  bounds: THREE.Box3;
  center: [number, number, number];
  halfExtents: [number, number, number];
  mesh?: THREE.Object3D;
  collapseParts?: GlassPaneCollapsePart[];
  partId?: string;
  smashed: boolean;
  supportNodes: number[];
}

/**
 * Shared smashable-glass model for player GLB panes and damaged parked procedural clones.
 * A pane smashes on a direct glass/pillar impact above `glassSmashMinSpeedKmh` or when an
 * impact deforms the surrounding cage pillars/roof/belt supports past `glassBreakDeformation`.
 */
export class VehicleGlassSystem {
  private readonly panes: GlassPaneRuntime[] = [];
  private readonly restByGeometry = new Map<THREE.BufferGeometry, Float32Array>();

  constructor(templates: GlassPaneTemplate[], softBody: CarSoftBody) {
    const cageCount = softBody.restPos.length / 3;
    for (const t of templates) {
      // Bind each pane to its 3 nearest cage nodes (its local pillar/roof/belt supports).
      // This localizes deformation-triggered smashing to the impact's corner of the greenhouse
      // instead of shattering every pane sharing the same roof tier.
      const supportNodes: number[] = [];
      const scored: Array<{ n: number; d: number }> = [];
      for (let n = 0; n < cageCount; n++) {
        const i3 = n * 3;
        const d =
          (softBody.restPos[i3] - t.center[0]) ** 2 +
          (softBody.restPos[i3 + 1] - t.center[1]) ** 2 +
          (softBody.restPos[i3 + 2] - t.center[2]) ** 2;
        scored.push({ n, d });
      }
      scored.sort((a, b) => a.d - b.d);
      for (let k = 0; k < Math.min(3, scored.length); k++) supportNodes.push(scored[k].n);
      if (t.collapseParts) {
        for (const part of t.collapseParts) {
          if (!this.restByGeometry.has(part.geometry)) {
            const posAttr = part.geometry.getAttribute('position') as THREE.BufferAttribute;
            this.restByGeometry.set(part.geometry, new Float32Array(posAttr.array as Float32Array));
          }
        }
      }
      this.panes.push({
        id: t.id,
        bounds: t.bounds.clone(),
        center: t.center,
        halfExtents: t.halfExtents,
        mesh: t.mesh,
        collapseParts: t.collapseParts,
        partId: t.partId,
        smashed: false,
        supportNodes,
      });
    }
  }

  hasPanes(): boolean {
    return this.panes.length > 0;
  }

  getSmashedIds(): string[] {
    const out: string[] = [];
    for (const p of this.panes) if (p.smashed) out.push(p.id);
    return out;
  }

  isPartSmashed(partId: string): boolean {
    return this.panes.some((p) => p.partId === partId && p.smashed);
  }

  private collapsePane(pane: GlassPaneRuntime): void {
    if (!pane.collapseParts) return;
    const cx = pane.center[0];
    const cy = pane.center[1];
    const cz = pane.center[2];
    for (const part of pane.collapseParts) {
      const posAttr = part.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
      if (!posAttr) continue;
      const arr = posAttr.array as Float32Array;
      for (let k = 0; k < part.vertexIndices.length; k++) {
        const i3 = part.vertexIndices[k] * 3;
        arr[i3] = cx;
        arr[i3 + 1] = cy;
        arr[i3 + 2] = cz;
      }
      posAttr.needsUpdate = true;
    }
  }

  private smashPane(pane: GlassPaneRuntime, onSmash?: (ev: GlassSmashEvent) => void, strength = 0.9): boolean {
    if (pane.smashed) return false;
    pane.smashed = true;
    if (pane.mesh) pane.mesh.visible = false;
    this.collapsePane(pane);
    if (onSmash) {
      onSmash({
        paneId: pane.id,
        center: pane.center,
        halfExtents: pane.halfExtents,
        partId: pane.partId,
        strength,
      });
    }
    return true;
  }

  /** Direct impact near a pane/pillar zone smashes all intact panes sharing that pane id. */
  applyImpact(
    localX: number,
    localY: number,
    localZ: number,
    speedKmh: number,
    onSmash?: (ev: GlassSmashEvent) => void,
  ): string[] {
    const cfg = CITY_CONFIG.softBody;
    if (!cfg.glassSmashEnabled || speedKmh < cfg.glassSmashMinSpeedKmh) return [];
    const smashed: string[] = [];
    const margin = 0.24;
    for (const pane of this.panes) {
      if (pane.smashed) continue;
      const b = pane.bounds;
      if (
        localX >= b.min.x - margin &&
        localX <= b.max.x + margin &&
        localY >= b.min.y - margin &&
        localY <= b.max.y + margin &&
        localZ >= b.min.z - margin &&
        localZ <= b.max.z + margin
      ) {
        if (this.smashPane(pane, onSmash, Math.max(0.45, Math.min(1, speedKmh / 85)))) smashed.push(pane.id);
      }
    }
    return smashed;
  }

  /** Smashes panes whose surrounding pillars/roof/belt cage supports deformed past the threshold. */
  checkDeformation(softBody: CarSoftBody, onSmash?: (ev: GlassSmashEvent) => void): string[] {
    const cfg = CITY_CONFIG.softBody;
    if (!cfg.glassSmashEnabled) return [];
    const threshold = Math.max(0.005, cfg.glassBreakDeformation);
    const smashed: string[] = [];
    for (const pane of this.panes) {
      if (pane.smashed) continue;
      let maxDisp = 0;
      for (let k = 0; k < pane.supportNodes.length; k++) {
        const i3 = pane.supportNodes[k] * 3;
        const dx = softBody.plasticOffset[i3] + softBody.elasticOffset[i3];
        const dy = softBody.plasticOffset[i3 + 1] + softBody.elasticOffset[i3 + 1];
        const dz = softBody.plasticOffset[i3 + 2] + softBody.elasticOffset[i3 + 2];
        const d = Math.hypot(dx, dy, dz);
        if (d > maxDisp) maxDisp = d;
        if (maxDisp >= threshold) break;
      }
      if (maxDisp >= threshold && this.smashPane(pane, onSmash, Math.max(0.5, Math.min(1, (maxDisp / threshold) * 0.75)))) smashed.push(pane.id);
    }
    return smashed;
  }

  /** Re-applies collapsed vertices after a cage skinning step overwrote shared procedural geometry. */
  applyCollapsed(): void {
    for (const pane of this.panes) {
      if (pane.smashed) this.collapsePane(pane);
    }
  }

  /** Restores all panes to intact glass (repair/reset). */
  reset(): void {
    for (const pane of this.panes) {
      if (!pane.smashed) continue;
      pane.smashed = false;
      if (pane.mesh) pane.mesh.visible = true;
      if (pane.collapseParts) {
        for (const part of pane.collapseParts) {
          const rest = this.restByGeometry.get(part.geometry);
          const posAttr = part.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
          if (!rest || !posAttr) continue;
          const arr = posAttr.array as Float32Array;
          for (let k = 0; k < part.vertexIndices.length; k++) {
            const i3 = part.vertexIndices[k] * 3;
            arr[i3] = rest[i3];
            arr[i3 + 1] = rest[i3 + 1];
            arr[i3 + 2] = rest[i3 + 2];
          }
          posAttr.needsUpdate = true;
        }
      }
    }
  }
}

/**
 * Scans cloned procedural coupe geometries for glass triangles (`aCarPart === GLASS`) and groups
 * them into windshield/rear/left/right panes that can be collapsed when smashed.
 */
export function createProceduralGlassTemplates(geometries: THREE.BufferGeometry[]): GlassPaneTemplate[] {
  interface Group {
    byGeom: Map<THREE.BufferGeometry, Set<number>>;
    min: THREE.Vector3;
    max: THREE.Vector3;
    count: number;
  }
  const groups = new Map<string, Group>();
  const tmp = new THREE.Vector3();
  for (const geom of geometries) {
    const partAttr = geom.getAttribute('aCarPart') as THREE.BufferAttribute | undefined;
    const posAttr = geom.getAttribute('position') as THREE.BufferAttribute | undefined;
    if (!partAttr || !posAttr) continue;
    const index = geom.index;
    const triCount = Math.floor((index ? index.count : posAttr.count) / 3);
    for (let t = 0; t < triCount; t++) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
      if (
        partAttr.getX(i0) !== SPORT_COUPE_PART.GLASS ||
        partAttr.getX(i1) !== SPORT_COUPE_PART.GLASS ||
        partAttr.getX(i2) !== SPORT_COUPE_PART.GLASS
      ) {
        continue;
      }
      const cx = (posAttr.getX(i0) + posAttr.getX(i1) + posAttr.getX(i2)) / 3;
      const cy = (posAttr.getY(i0) + posAttr.getY(i1) + posAttr.getY(i2)) / 3;
      const cz = (posAttr.getZ(i0) + posAttr.getZ(i1) + posAttr.getZ(i2)) / 3;
      let paneId: string;
      if (Math.abs(cx) > 0.45 && cy > 0.75) paneId = cx < 0 ? 'door_L' : 'door_R';
      else if (cz > 0.25 && cy > 0.75) paneId = 'windshield';
      else if (cz < -0.65 && cy > 0.75) paneId = 'rear';
      else if (Math.abs(cx) > 0.45) paneId = cx < 0 ? 'door_L' : 'door_R';
      else paneId = cz >= 0 ? 'windshield' : 'rear';
      let group = groups.get(paneId);
      if (!group) {
        group = {
          byGeom: new Map(),
          min: new THREE.Vector3(Infinity, Infinity, Infinity),
          max: new THREE.Vector3(-Infinity, -Infinity, -Infinity),
          count: 0,
        };
        groups.set(paneId, group);
      }
      let set = group.byGeom.get(geom);
      if (!set) {
        set = new Set<number>();
        group.byGeom.set(geom, set);
      }
      for (const idx of [i0, i1, i2]) {
        if (set.has(idx)) continue;
        set.add(idx);
        tmp.set(posAttr.getX(idx), posAttr.getY(idx), posAttr.getZ(idx));
        group.min.min(tmp);
        group.max.max(tmp);
        group.count += 1;
      }
    }
  }
  const out: GlassPaneTemplate[] = [];
  for (const [id, group] of groups) {
    if (group.count === 0) continue;
    const bounds = new THREE.Box3(group.min.clone(), group.max.clone());
    const center = bounds.getCenter(new THREE.Vector3());
    const size = bounds.getSize(new THREE.Vector3());
    const collapseParts: GlassPaneCollapsePart[] = [];
    for (const [geometry, set] of group.byGeom) {
      collapseParts.push({ geometry, vertexIndices: [...set] });
    }
    out.push({
      id,
      bounds,
      center: [center.x, center.y, center.z],
      halfExtents: [Math.max(0.05, size.x * 0.5), Math.max(0.05, size.y * 0.5), Math.max(0.05, size.z * 0.5)],
      collapseParts,
      partId: id === 'door_L' || id === 'door_R' ? id : undefined,
    });
  }
  return out;
}
