import * as THREE from 'three';
import { CITY_CONFIG, getSunAngles } from '../config/cityConfig';
import { HORIZON_SHADOW_UNIFORMS } from '../lighting/horizonShadow';
import { type CityConfig } from './config';
import type { HorizonShadowJob, HorizonShadowResult, ShadowHeightResolution } from './horizonShadowSweep';

const SNAP_METERS = 250;

function makeHeightTexture(resolution: ShadowHeightResolution): THREE.DataTexture {
  const texture = new THREE.DataTexture(new Uint16Array(resolution * resolution), resolution,
    resolution, THREE.RedFormat, THREE.HalfFloatType);
  texture.name = 'horizon-shadow-height-' + resolution;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  return texture;
}

function halfToFloat(value: number): number {
  const sign = (value & 0x8000) ? -1 : 1;
  const exponent = (value >> 10) & 0x1f;
  const fraction = value & 0x3ff;
  if (exponent === 0) return sign * Math.pow(2, -14) * (fraction / 1024);
  if (exponent === 31) return fraction ? NaN : sign * Infinity;
  return sign * Math.pow(2, exponent - 15) * (1 + fraction / 1024);
}

/** Owns reusable texture storage and publishes completed worker sweeps on quiet frames. */
export class HorizonShadowMap {
  lastSweepMs: number | undefined;
  // Double-buffer each resolution: publish into the inactive texture so Metal never
  // waits for a texture that was sampled by the immediately preceding render.
  private readonly textures = {
    256: [makeHeightTexture(256), makeHeightTexture(256)],
    512: [makeHeightTexture(512), makeHeightTexture(512)],
  };
  private readonly activeTextureIndex: Record<ShadowHeightResolution, number> = { 256: 0, 512: 0 };
  private readonly output = { 256: new Uint16Array(256 * 256), 512: new Uint16Array(512 * 512) };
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
    const elev = halfToFloat(data[Math.floor(v * width) * width + Math.floor(u * width)]) * uMaxHeight.value;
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
      const nextIndex = 1 - this.activeTextureIndex[job.resolution];
      const texture = this.textures[job.resolution][nextIndex];
      // Publish pixels and the matching world transform together.
      (texture.image.data as unknown as Uint16Array).set(pixels);
      texture.needsUpdate = true;
      uniforms.uShadowHeightMap.value = texture;
      this.activeTextureIndex[job.resolution] = nextIndex;
      uniforms.uShadowHeightDomain.value.set(job.minX, job.minZ,
        1 / (job.texelSize * job.resolution), job.texelSize);
      uniforms.uMacroShadowStrength.value = effectiveMacroStrength;
      this.output[job.resolution] = pixels;
      this.lastSweepMs = sweepMs;
      this.pending = undefined;
    }

    if (this.busy) return;
    const resolution = String(horizon.shadowHeightResolution) === '512' ? 512 : 256;
    // At 512² this is an exact 2km square at 4m/texel, centered on the snapped player ring.
    // 256² remains a 2km square at 8m/texel for the lower-cost debug option.
    const halfSpan = 1024;
    const texelSize = 2 * halfSpan / resolution;
    // Snap by whole texels so a recenter preserves the sampling lattice in the overlap.
    const stride = Math.max(1, Math.round(SNAP_METERS / texelSize)) * texelSize;
    const minX = Math.round(worldX / stride) * stride - halfSpan;
    const minZ = Math.round(worldZ / stride) * stride - halfSpan;
    const { sunAzimuth: azimuth, sunElevation: elevation } = getSunAngles();
    const azimuthRad = azimuth * Math.PI / 180;
    const elevationRad = elevation * Math.PI / 180;
    HORIZON_SHADOW_UNIFORMS.uShadowSunDirection.value.set(
      Math.cos(elevationRad) * Math.sin(azimuthRad), Math.sin(elevationRad),
      Math.cos(elevationRad) * Math.cos(azimuthRad));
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
    if (this.textures[256].includes(uniforms.uShadowHeightMap.value as THREE.DataTexture) ||
        this.textures[512].includes(uniforms.uShadowHeightMap.value as THREE.DataTexture)) {
      uniforms.uShadowHeightMap.value = null;
      uniforms.uMacroShadowStrength.value = 0;
    }
    for (const texture of [...this.textures[256], ...this.textures[512]]) texture.dispose();
  }
}
