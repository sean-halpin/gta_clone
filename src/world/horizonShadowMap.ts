import * as THREE from 'three';
import { CITY_CONFIG, getSunAngles } from '../config/cityConfig';
import { HORIZON_SHADOW_UNIFORMS } from '../lighting/horizonShadow';
import { type CityConfig } from './config';
import type { HorizonShadowJob, HorizonShadowResult, ShadowHeightResolution } from './horizonShadowSweep';

const SNAP_METERS = 250;

function makeHeightTexture(resolution: ShadowHeightResolution): THREE.DataTexture {
  const texture = new THREE.DataTexture(new Uint8Array(resolution * resolution), resolution,
    resolution, THREE.RedFormat, THREE.UnsignedByteType);
  texture.name = 'horizon-shadow-height-' + resolution;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  return texture;
}

/** Owns reusable texture storage and publishes completed worker sweeps on quiet frames. */
export class HorizonShadowMap {
  lastSweepMs: number | undefined;
  private readonly textures = { 256: makeHeightTexture(256), 512: makeHeightTexture(512) };
  private readonly output = { 256: new Uint8Array(256 * 256), 512: new Uint8Array(512 * 512) };
  private worker: Worker | undefined;
  private pending: HorizonShadowResult | undefined;
  private lastRequest: HorizonShadowJob | undefined;
  private busy = false;
  private failed = false;

  constructor(private readonly city: CityConfig) {}

  /** Checks the map beyond the near flare occlusion boxes, using the CPU-resident texels. */
  blocksFarSun = (position: THREE.Vector3, direction: THREE.Vector3): boolean => {
    const { uShadowHeightMap, uShadowHeightDomain, uMaxHeight } = HORIZON_SHADOW_UNIFORMS;
    const texture = uShadowHeightMap.value;
    if (!texture || !CITY_CONFIG.lighting.shadowsEnabled) return false;
    const horiz = Math.hypot(direction.x, direction.z);
    const distance = 152 / Math.max(0.01, horiz);
    const height = position.y + distance * direction.y;
    if (height >= uMaxHeight.value) return false;
    const domain = uShadowHeightDomain.value;
    const u = (position.x + distance * direction.x - domain.x) * domain.z;
    const v = (position.z + distance * direction.z - domain.y) * domain.z;
    if (u < 0 || u >= 1 || v < 0 || v >= 1) return false;
    const { data, width } = texture.image;
    const elev = data[Math.floor(v * width) * width + Math.floor(u * width)] * uMaxHeight.value / 255;
    return elev > height + 2;
  };

  get updating(): boolean {
    return CITY_CONFIG.horizon.shadowHeightMapEnabled && CITY_CONFIG.lighting.enabled &&
      CITY_CONFIG.lighting.shadowsEnabled && (this.busy || this.pending !== undefined);
  }

  update(worldX: number, worldZ: number, canPublish: boolean): void {
    const { horizon, lighting, crowns, zoning } = CITY_CONFIG;
    const uniforms = HORIZON_SHADOW_UNIFORMS;
    const enabled = !this.failed && horizon.shadowHeightMapEnabled && lighting.enabled && lighting.shadowsEnabled;
    uniforms.uShadowSoftness.value = Math.max(0.1, horizon.shadowHeightSoftness);
    uniforms.uMacroShadowHandoff.value = horizon.shadowHeightHandoff ? 1 : 0;
    const effectiveMacroStrength = THREE.MathUtils.clamp(horizon.shadowHeightStrength * lighting.shadowDarkness, 0, 1);
    uniforms.uMacroShadowStrength.value = enabled && uniforms.uShadowHeightMap.value
      ? effectiveMacroStrength : 0;
    if (!enabled || !canPublish || typeof Worker === 'undefined') return;

    if (this.pending) {
      const { job, pixels, sweepMs } = this.pending;
      const texture = this.textures[job.resolution];
      // Publish pixels and the matching world transform together.
      (texture.image.data as Uint8Array).set(pixels);
      texture.needsUpdate = true;
      uniforms.uShadowHeightMap.value = texture;
      uniforms.uShadowHeightDomain.value.set(job.minX, job.minZ,
        1 / (job.texelSize * job.resolution), job.texelSize);
      uniforms.uMacroShadowStrength.value = effectiveMacroStrength;
      this.output[job.resolution] = pixels;
      this.lastSweepMs = sweepMs;
      this.pending = undefined;
    }

    if (this.busy) return;
    const resolution = String(horizon.shadowHeightResolution) === '512' ? 512 : 256;
    const halfSpan = Math.max(2048, Math.min(2600, horizon.horizonRadius) + SNAP_METERS);
    const texelSize = 2 * halfSpan / resolution;
    // Snap by whole texels so a recenter preserves the sampling lattice in the overlap.
    const stride = Math.max(1, Math.round(SNAP_METERS / texelSize)) * texelSize;
    const minX = Math.round(worldX / stride) * stride - halfSpan;
    const minZ = Math.round(worldZ / stride) * stride - halfSpan;
    const { sunAzimuth: azimuth, sunElevation: elevation } = getSunAngles();
    const previous = this.lastRequest;
    const lastCrown = previous?.crownSettings;
    const lastZoning = previous?.zoningSettings;
    const sameLayout = previous?.resolution === resolution && previous.minX === minX &&
      previous.minZ === minZ && previous.texelSize === texelSize &&
      lastCrown?.enabled === crowns.enabled && lastCrown.spireMinFloors === crowns.spireMinFloors &&
      lastCrown.spireProbability === crowns.spireProbability && lastCrown.spireMinHeight === crowns.spireMinHeight &&
      lastCrown.spireMaxHeight === crowns.spireMaxHeight && lastCrown.zigguratProbability === crowns.zigguratProbability &&
      lastZoning?.enabled === zoning.enabled && lastZoning.zoningHeightContrast === zoning.zoningHeightContrast &&
      lastZoning?.heroTowerProbability === zoning.heroTowerProbability &&
      lastZoning?.heroTowerMultiplier === zoning.heroTowerMultiplier &&
      lastZoning?.parkDensity === zoning.parkDensity;
    if (sameLayout && previous.azimuth === azimuth && previous.elevation === elevation) return;
    const layoutKey = sameLayout ? previous.layoutKey :
      `${resolution},${minX},${minZ},${texelSize},${crowns.enabled},${crowns.spireMinFloors},${crowns.spireProbability},${crowns.spireMinHeight},${crowns.spireMaxHeight},${crowns.zigguratProbability},${zoning.enabled},${zoning.zoningHeightContrast},${zoning.heroTowerProbability},${zoning.heroTowerMultiplier},${zoning.parkDensity}`;

    if (!this.worker) {
      this.worker = new Worker(new URL('./horizonShadow.worker.ts', import.meta.url), { type: 'module' });
      this.worker.onmessage = (event: MessageEvent<HorizonShadowResult>) => {
        this.pending = event.data;
        this.busy = false;
      };
      this.worker.onerror = (error) => {
        console.error('Horizon shadow worker failed', error.message);
        this.busy = false;
        this.failed = true;
        this.worker?.terminate();
      };
    }

    const job: HorizonShadowJob = { resolution, minX, minZ, texelSize, azimuth, elevation,
      layoutKey, crownSettings: { ...crowns }, zoningSettings: { ...zoning }, city: this.city };
    const pixels = this.output[resolution];
    this.lastRequest = job;
    this.busy = true;
    this.worker.postMessage({ job, pixels }, [pixels.buffer]);
  }

  dispose(): void {
    this.worker?.terminate();
    const uniforms = HORIZON_SHADOW_UNIFORMS;
    if (uniforms.uShadowHeightMap.value === this.textures[256] ||
        uniforms.uShadowHeightMap.value === this.textures[512]) {
      uniforms.uShadowHeightMap.value = null;
      uniforms.uMacroShadowStrength.value = 0;
    }
    this.textures[256].dispose();
    this.textures[512].dispose();
  }
}
