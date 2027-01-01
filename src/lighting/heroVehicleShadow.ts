import * as THREE from 'three';
import { CITY_CONFIG, getSunAngles } from '../config/cityConfig';
import type { LoadedHeroCarModel } from '../vehicle/carModelLoader';
import { PLAYER_WHEEL_SPECS } from '../vehicle/playerCarSpec';
import { VEHICLE_PART_IDS, type VehiclePartRuntime } from '../vehicle/vehicleParts';

export const HERO_SHADOW_MAP_SIZE = 1024;
export const HERO_SHADOW_HALF_EXTENT = 7.5; // 15m span / 1024 = 1.4648 cm/texel
export const HERO_SHADOW_TEXEL_SIZE = 1 / HERO_SHADOW_MAP_SIZE;
export const HERO_SHADOW_WORLD_PER_TEXEL = (2 * HERO_SHADOW_HALF_EXTENT) / HERO_SHADOW_MAP_SIZE;
export const HERO_SHADOW_CAM_DISTANCE = 15.0;
export const HERO_SHADOW_NEAR = 2.0;
export const HERO_SHADOW_FAR = 30.0;
export const HERO_SHADOW_CAR_HEIGHT = 1.44;
export const HERO_SHADOW_MAX_SHIFT = 3.5;

/**
 * Shared uniforms sampled by `infiniteGround.ts` and `analyticNightLighting.ts`.
 * Updated every frame immediately after the standalone offscreen hero depth pass.
 * Zero extra Three.js DirectionalLights (preserves `NUM_DIR_LIGHTS` and program budget).
 */
export const HERO_SHADOW_UNIFORMS = {
  uHeroShadowMap: { value: null as THREE.DepthTexture | null },
  uHeroShadowMatrix: { value: new THREE.Matrix4() },
  uHeroShadowTexelSize: { value: HERO_SHADOW_TEXEL_SIZE },
  uHeroShadowStrength: { value: 0.0 },
  // Distance-clamped rear taillight ground bounce (world-space rear bumper midpoint & rear dir + intensity).
  uHeroTailPos: { value: new THREE.Vector3(0, -100, 0) },
  uHeroTailDir: { value: new THREE.Vector4(0, 0, -1, 0) },
};

/**
 * Shared GLSL helper for crisp 9-tap Poisson PCF sampling of the hero vehicle
 * depth map. Uses zero `discard` instructions and a smooth 5% UV border fade
 * so the tight ortho frustum edge never appears on roads or curbs.
 */
export const HERO_SHADOW_GLSL = /* glsl */ `
uniform sampler2D uHeroShadowMap;
uniform mat4 uHeroShadowMatrix;
uniform float uHeroShadowTexelSize;
uniform float uHeroShadowStrength;
uniform vec3 uHeroTailPos;
uniform vec4 uHeroTailDir;

float sampleHeroVehicleShadow(vec3 worldPos, vec3 worldNormal) {
  if (uHeroShadowStrength <= 0.001) return 1.0;

  vec4 heroShCoord = uHeroShadowMatrix * vec4(worldPos, 1.0);
  vec3 heroProj = heroShCoord.xyz / max(heroShCoord.w, 1e-4);

  if (heroProj.x < 0.0 || heroProj.x > 1.0 || heroProj.y < 0.0 || heroProj.y > 1.0 || heroProj.z < 0.0 || heroProj.z > 1.0) {
    return 1.0;
  }

  float heroBorderDist = min(min(heroProj.x, 1.0 - heroProj.x), min(heroProj.y, 1.0 - heroProj.y));
  float heroBorderFade = smoothstep(0.0, 0.05, heroBorderDist);
  if (heroBorderFade <= 0.001) return 1.0;

  float heroBias = 0.0018 + 0.0014 * (1.0 - clamp(worldNormal.y, 0.0, 1.0));
  float heroReceiverDepth = heroProj.z - heroBias;
  float heroRadius = uHeroShadowTexelSize * 1.45;
  vec2 heroUv = heroProj.xy;

  float heroLit = 0.0;
  heroLit += step(heroReceiverDepth, texture2D(uHeroShadowMap, heroUv + vec2(-0.326212, -0.405810) * heroRadius).r);
  heroLit += step(heroReceiverDepth, texture2D(uHeroShadowMap, heroUv + vec2(-0.840144, -0.073580) * heroRadius).r);
  heroLit += step(heroReceiverDepth, texture2D(uHeroShadowMap, heroUv + vec2(-0.695914,  0.457137) * heroRadius).r);
  heroLit += step(heroReceiverDepth, texture2D(uHeroShadowMap, heroUv + vec2(-0.203345,  0.620716) * heroRadius).r);
  heroLit += step(heroReceiverDepth, texture2D(uHeroShadowMap, heroUv + vec2( 0.962340, -0.194983) * heroRadius).r);
  heroLit += step(heroReceiverDepth, texture2D(uHeroShadowMap, heroUv + vec2( 0.473434, -0.480026) * heroRadius).r);
  heroLit += step(heroReceiverDepth, texture2D(uHeroShadowMap, heroUv + vec2( 0.519456,  0.767022) * heroRadius).r);
  heroLit += step(heroReceiverDepth, texture2D(uHeroShadowMap, heroUv + vec2( 0.185461, -0.893124) * heroRadius).r);
  heroLit += step(heroReceiverDepth, texture2D(uHeroShadowMap, heroUv).r);

  float heroShadow = heroLit * (1.0 / 9.0);
  return mix(1.0, heroShadow, heroBorderFade * uHeroShadowStrength);
}

// Distance-clamped warm-red taillight bounce behind the hero rear bumper (opaque, zero extra lights).
vec3 sampleHeroTaillightBounce(vec3 worldPos, vec3 worldNormal) {
  float intensity = uHeroTailDir.w;
  if (intensity <= 0.001 || worldPos.y > 0.55 || worldNormal.y < 0.25) return vec3(0.0);
  vec2 delta = worldPos.xz - uHeroTailPos.xz;
  float dist2 = dot(delta, delta);
  if (dist2 > 18.0) return vec3(0.0);
  vec2 rearDir = normalize(uHeroTailDir.xz + vec2(1e-5, 0.0));
  vec2 sideDir = vec2(-rearDir.y, rearDir.x);
  float along = dot(delta, rearDir);
  float across = abs(dot(delta, sideDir));
  float fwdMask = smoothstep(-0.35, 0.25, along) * (1.0 - smoothstep(0.6, 4.0, along));
  float latMask = 1.0 - smoothstep(0.55, 1.85, across);
  // Twin left/right taillight peaks so the bounce feels sculpted instead of one flat blob.
  float twinL = exp(-pow((across - 0.58) / 0.52, 2.0));
  float falloff = exp(-max(along, 0.0) * 0.62) * (0.45 + 0.55 * twinL);
  float yFade = 1.0 - smoothstep(0.05, 0.55, abs(worldPos.y - uHeroTailPos.y));
  float mask = fwdMask * latMask * falloff * yFade * intensity;
  return vec3(1.0, 0.11, 0.05) * mask;
}
`;

export interface HeroShadowGateInputs {
  playerActive: boolean;
  lightingEnabled: boolean;
  shadowsEnabled: boolean;
  shadowDarkness: number;
  sunElevationDeg: number;
  sunIntensity: number;
}

/** Pure gate predicate tested by vitest: skips the depth pass completely when inactive/night/disabled. */
export function shouldSkipHeroShadowPass(inputs: HeroShadowGateInputs): boolean {
  return (
    !inputs.playerActive ||
    !inputs.lightingEnabled ||
    !inputs.shadowsEnabled ||
    inputs.shadowDarkness <= 0 ||
    inputs.sunElevationDeg <= 0 ||
    inputs.sunIntensity <= 0
  );
}

/** Pure helper computing down-sun ground shift magnitude for low Golden Hour sun angles. */
export function computeHeroShadowGroundShift(
  sunElevationDeg: number,
  carHeight = HERO_SHADOW_CAR_HEIGHT,
  maxShift = HERO_SHADOW_MAX_SHIFT,
): number {
  const clampedEl = Math.max(1, Math.min(89, sunElevationDeg));
  const tanEl = Math.tan((clampedEl * Math.PI) / 180);
  return Math.min(maxShift, (carHeight * 0.5) / Math.max(tanEl, 0.2));
}

/**
 * Pure texel-snapping helper: snaps an ortho frustum center along the light camera's
 * local XY plane to exact texel increments to prevent edge swimming/shimmer.
 */
export function snapOrthoLightCenter(
  center: THREE.Vector3,
  lightRight: THREE.Vector3,
  lightUp: THREE.Vector3,
  halfExtent: number,
  mapSize: number,
  out: THREE.Vector3,
): THREE.Vector3 {
  const worldPerTexel = (2 * halfExtent) / mapSize;
  const lx = center.dot(lightRight);
  const ly = center.dot(lightUp);
  const sx = Math.round(lx / worldPerTexel) * worldPerTexel;
  const sy = Math.round(ly / worldPerTexel) * worldPerTexel;
  return out
    .copy(center)
    .addScaledVector(lightRight, sx - lx)
    .addScaledVector(lightUp, sy - ly);
}

/**
 * Pure UV clamp/border-fade helper mirroring GLSL `sampleHeroVehicleShadow` for unit tests.
 */
export function computeHeroShadowBorderFade(u: number, v: number, z: number): number {
  if (u < 0 || u > 1 || v < 0 || v > 1 || z < 0 || z > 1) return 0;
  const dist = Math.min(Math.min(u, 1 - u), Math.min(v, 1 - v));
  const t = Math.max(0, Math.min(1, dist / 0.05));
  return t * t * (3 - 2 * t);
}

interface BodySegment {
  partRuntime: VehiclePartRuntime | null;
  srcGeom: THREE.BufferGeometry;
  vertexOffset: number;
  vertexCount: number;
  indexOffset: number;
  indexCount: number;
  baseIndices: Uint32Array | Uint16Array | null;
  wasDetached: boolean;
}

const BIAS_MATRIX = new THREE.Matrix4().set(
  0.5, 0.0, 0.0, 0.5,
  0.0, 0.5, 0.0, 0.5,
  0.0, 0.0, 0.5, 0.5,
  0.0, 0.0, 0.0, 1.0,
);

/**
 * Converts a source geometry into a lightweight position-only indexed BufferGeometry
 * (no normals, UVs, vertex colors, or custom attributes).
 */
function buildPositionOnlyIndexed(src: THREE.BufferGeometry): THREE.BufferGeometry {
  const posAttr = src.getAttribute('position') as THREE.BufferAttribute;
  const count = posAttr.count;
  const positions = new Float32Array(count * 3);
  positions.set(posAttr.array as Float32Array);

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  if (src.index) {
    const srcIdx = src.index.array;
    const dstIdx = count <= 65535 ? new Uint16Array(srcIdx.length) : new Uint32Array(srcIdx.length);
    dstIdx.set(srcIdx);
    geom.setIndex(new THREE.BufferAttribute(dstIdx, 1));
  } else {
    const dstIdx = count <= 65535 ? new Uint16Array(count) : new Uint32Array(count);
    for (let i = 0; i < count; i++) dstIdx[i] = i;
    geom.setIndex(new THREE.BufferAttribute(dstIdx, 1));
  }
  return geom;
}

/**
 * Dedicated standalone 1024×1024 per-frame Hero Vehicle Shadow Map system.
 *
 * Uses a single `WebGLRenderTarget` with `DepthTexture` (`DepthFormat`, `UnsignedIntType`,
 * `NearestFilter`) and an internal `OrthographicCamera` — ZERO extra Three.js lights.
 * Renders the hero coupe in strictly 2 draw calls sharing ONE `MeshDepthMaterial` program:
 *   1. Consolidated chassis + all attached body panels (1-instance `InstancedMesh`).
 *   2. All 4 wheels synced to live Jolt suspension/steering/spin (4-instance `InstancedMesh`).
 */
export class HeroVehicleShadowSystem {
  readonly mapSize: number;
  readonly halfExtent: number;
  readonly renderTarget: THREE.WebGLRenderTarget;
  readonly depthTexture: THREE.DepthTexture;
  readonly lightCamera: THREE.OrthographicCamera;
  readonly depthMaterial: THREE.MeshDepthMaterial;
  readonly shadowScene = new THREE.Scene();

  private readonly carRoot = new THREE.Group();
  private bodyMesh: THREE.InstancedMesh | null = null;
  private bodyGeom: THREE.BufferGeometry | null = null;
  private bodySegments: BodySegment[] = [];
  private wheelsMesh: THREE.InstancedMesh | null = null;
  private wheelGeom: THREE.BufferGeometry | null = null;

  private readonly sunDir = new THREE.Vector3(0, 1, 0);
  private readonly sunHoriz = new THREE.Vector3();
  private readonly worldUp = new THREE.Vector3(0, 1, 0);
  private readonly altUp = new THREE.Vector3(0, 0, 1);
  private readonly lightRight = new THREE.Vector3();
  private readonly lightUp = new THREE.Vector3();
  private readonly lightForward = new THREE.Vector3();
  private readonly focusCenter = new THREE.Vector3();
  private readonly snappedCenter = new THREE.Vector3();
  private readonly invRootMatrix = new THREE.Matrix4();
  private readonly tmpWheelMat = new THREE.Matrix4();
  private readonly tmpMirrorMat = new THREE.Matrix4().makeRotationY(Math.PI);
  private readonly identityMat = new THREE.Matrix4();

  private meshOffsetY = 0;
  private lastDrawCalls = 0;
  private lastPassMs = 0;
  private lastSkipped = true;
  private bodyPosDirty = true;

  constructor(mapSize = HERO_SHADOW_MAP_SIZE, halfExtent = HERO_SHADOW_HALF_EXTENT) {
    this.mapSize = mapSize;
    this.halfExtent = halfExtent;

    this.depthTexture = new THREE.DepthTexture(mapSize, mapSize);
    this.depthTexture.type = THREE.UnsignedIntType;
    this.depthTexture.format = THREE.DepthFormat;
    this.depthTexture.minFilter = THREE.NearestFilter;
    this.depthTexture.magFilter = THREE.NearestFilter;
    this.depthTexture.generateMipmaps = false;
    this.depthTexture.wrapS = THREE.ClampToEdgeWrapping;
    this.depthTexture.wrapT = THREE.ClampToEdgeWrapping;

    this.renderTarget = new THREE.WebGLRenderTarget(mapSize, mapSize, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      format: THREE.RGBAFormat,
      depthBuffer: true,
      stencilBuffer: false,
      samples: 0,
      generateMipmaps: false,
    });
    this.renderTarget.depthTexture = this.depthTexture;

    this.lightCamera = new THREE.OrthographicCamera(
      -halfExtent,
      halfExtent,
      halfExtent,
      -halfExtent,
      HERO_SHADOW_NEAR,
      HERO_SHADOW_FAR,
    );
    this.lightCamera.matrixAutoUpdate = true;

    // Single shared depth material; BOTH body and wheels are InstancedMeshes so they
    // share ONE compiled WebGL shader program (+1 program total across the whole engine).
    this.depthMaterial = new THREE.MeshDepthMaterial({
      depthPacking: THREE.BasicDepthPacking,
      colorWrite: false,
      side: THREE.FrontSide,
    });
    this.depthMaterial.name = 'hero-vehicle-shadow-depth';

    this.carRoot.name = 'hero-shadow-caster-root';
    this.shadowScene.add(this.carRoot);

    HERO_SHADOW_UNIFORMS.uHeroShadowMap.value = this.depthTexture;
    HERO_SHADOW_UNIFORMS.uHeroShadowTexelSize.value = 1 / mapSize;
  }

  get drawCalls(): number {
    return this.lastDrawCalls;
  }

  get passMs(): number {
    return this.lastPassMs;
  }

  get skipped(): boolean {
    return this.lastSkipped;
  }

  /**
   * Rebuilds the 2 consolidated caster meshes whenever the player hero model finishes loading
   * (or falls back to the procedural coupe).
   */
  syncModel(model: LoadedHeroCarModel, partRuntimes: readonly VehiclePartRuntime[]): void {
    this.clearCasters();
    this.meshOffsetY = model.metrics.meshOffsetY;

    // 1. Consolidated body + all detachable panels (1 instanced draw call).
    const sources: Array<{ geom: THREE.BufferGeometry; part: VehiclePartRuntime | null }> = [
      { geom: model.chassis, part: null },
    ];
    if (model.parts) {
      for (const id of VEHICLE_PART_IDS) {
        const tpl = model.parts[id];
        if (!tpl) continue;
        const runtime = partRuntimes.find((p) => p.id === id) ?? null;
        sources.push({ geom: tpl.geometry, part: runtime });
      }
    }

    let totalVerts = 0;
    let totalIndices = 0;
    for (const s of sources) {
      const pAttr = s.geom.getAttribute('position');
      totalVerts += pAttr.count;
      totalIndices += s.geom.index ? s.geom.index.count : pAttr.count;
    }

    const posArray = new Float32Array(totalVerts * 3);
    const useUint32 = totalVerts > 65535;
    const idxArray = useUint32 ? new Uint32Array(totalIndices) : new Uint16Array(totalIndices);

    let vCursor = 0;
    let iCursor = 0;
    this.bodySegments = [];

    for (const s of sources) {
      const pAttr = s.geom.getAttribute('position') as THREE.BufferAttribute;
      const vCount = pAttr.count;
      posArray.set(pAttr.array as Float32Array, vCursor * 3);

      const srcIdx = s.geom.index ? s.geom.index.array : null;
      const iCount = srcIdx ? srcIdx.length : vCount;
      const segIdx = useUint32 ? new Uint32Array(iCount) : new Uint16Array(iCount);
      if (srcIdx) {
        for (let k = 0; k < iCount; k++) segIdx[k] = srcIdx[k] + vCursor;
      } else {
        for (let k = 0; k < iCount; k++) segIdx[k] = k + vCursor;
      }
      idxArray.set(segIdx, iCursor);

      this.bodySegments.push({
        partRuntime: s.part,
        srcGeom: s.geom,
        vertexOffset: vCursor,
        vertexCount: vCount,
        indexOffset: iCursor,
        indexCount: iCount,
        baseIndices: segIdx,
        wasDetached: s.part ? s.part.detached : false,
      });

      vCursor += vCount;
      iCursor += iCount;
    }

    const bodyGeom = new THREE.BufferGeometry();
    const posAttr = new THREE.BufferAttribute(posArray, 3);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    bodyGeom.setAttribute('position', posAttr);
    const idxAttr = new THREE.BufferAttribute(idxArray, 1);
    idxAttr.setUsage(THREE.DynamicDrawUsage);
    bodyGeom.setIndex(idxAttr);
    bodyGeom.computeBoundingSphere();
    this.bodyGeom = bodyGeom;

    const bodyMesh = new THREE.InstancedMesh(bodyGeom, this.depthMaterial, 1);
    bodyMesh.name = 'hero-shadow-body-caster';
    bodyMesh.setMatrixAt(0, this.identityMat);
    bodyMesh.instanceMatrix.needsUpdate = true;
    bodyMesh.position.y = this.meshOffsetY;
    bodyMesh.frustumCulled = false;
    this.carRoot.add(bodyMesh);
    this.bodyMesh = bodyMesh;
    this.bodyPosDirty = true;

    // 2. All 4 wheels via a single 4-instance InstancedMesh (1 draw call).
    const refWheel = model.wheels.FL?.spin ?? model.wheels.FR?.spin ?? model.wheels.RL?.spin ?? model.wheels.RR?.spin;
    if (refWheel) {
      const wheelGeom = buildPositionOnlyIndexed(refWheel);
      wheelGeom.computeBoundingSphere();
      this.wheelGeom = wheelGeom;

      const wheelsMesh = new THREE.InstancedMesh(wheelGeom, this.depthMaterial, PLAYER_WHEEL_SPECS.length);
      wheelsMesh.name = 'hero-shadow-wheels-caster';
      wheelsMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      wheelsMesh.frustumCulled = false;
      this.carRoot.add(wheelsMesh);
      this.wheelsMesh = wheelsMesh;
    }
  }

  /** Marks body positions dirty when soft-body deformation changed or vehicle repaired. */
  markBodyDirty(): void {
    this.bodyPosDirty = true;
  }

  private clearCasters(): void {
    if (this.bodyMesh) {
      this.carRoot.remove(this.bodyMesh);
      this.bodyMesh.dispose();
      this.bodyMesh = null;
    }
    if (this.bodyGeom) {
      this.bodyGeom.dispose();
      this.bodyGeom = null;
    }
    if (this.wheelsMesh) {
      this.carRoot.remove(this.wheelsMesh);
      this.wheelsMesh.dispose();
      this.wheelsMesh = null;
    }
    if (this.wheelGeom) {
      this.wheelGeom.dispose();
      this.wheelGeom = null;
    }
    this.bodySegments = [];
  }

  /** Syncs bent/detached panel geometry into the single consolidated caster buffer (zero allocs). */
  private syncBodyGeometry(forcePositions: boolean): void {
    if (!this.bodyGeom) return;
    const posAttr = this.bodyGeom.getAttribute('position') as THREE.BufferAttribute;
    const idxAttr = this.bodyGeom.getIndex() as THREE.BufferAttribute;
    const posArr = posAttr.array as Float32Array;
    const idxArr = idxAttr.array as Uint16Array | Uint32Array;

    let posChanged = false;
    let detachChanged = false;

    for (let i = 0; i < this.bodySegments.length; i++) {
      const seg = this.bodySegments[i];
      const detached = seg.partRuntime ? seg.partRuntime.detached : false;
      if (detached !== seg.wasDetached) {
        seg.wasDetached = detached;
        detachChanged = true;
      }
      if ((forcePositions || this.bodyPosDirty) && !detached) {
        const srcPos = seg.srcGeom.getAttribute('position') as THREE.BufferAttribute;
        posArr.set(srcPos.array as Float32Array, seg.vertexOffset * 3);
        posChanged = true;
      }
    }

    if (posChanged) {
      posAttr.needsUpdate = true;
    }
    if (detachChanged) {
      let writeIdx = 0;
      for (let i = 0; i < this.bodySegments.length; i++) {
        const seg = this.bodySegments[i];
        if (seg.partRuntime && seg.partRuntime.detached) continue;
        if (seg.baseIndices) {
          idxArr.set(seg.baseIndices, writeIdx);
          writeIdx += seg.indexCount;
        }
      }
      this.bodyGeom.setDrawRange(0, writeIdx);
      idxAttr.needsUpdate = true;
    }
    this.bodyPosDirty = false;
  }

  /**
   * Renders the hero vehicle shadow depth map if active/lit, or skips cleanly (0 draw calls).
   * Safe against mutating `renderer.shadowMap.needsUpdate` on the cached city shadow map.
   */
  render(
    renderer: THREE.WebGLRenderer,
    carGroup: THREE.Group,
    wheelHubs: readonly THREE.Group[],
    wheelSpins: readonly THREE.Group[],
    playerActive: boolean,
    softBodyDirty: boolean,
  ): void {
    const l = CITY_CONFIG.lighting;
    const angles = getSunAngles();

    if (
      !this.bodyMesh ||
      shouldSkipHeroShadowPass({
        playerActive: playerActive && carGroup.visible,
        lightingEnabled: l.enabled,
        shadowsEnabled: l.shadowsEnabled,
        shadowDarkness: l.shadowDarkness,
        sunElevationDeg: angles.sunElevation,
        sunIntensity: l.sunIntensity,
      })
    ) {
      HERO_SHADOW_UNIFORMS.uHeroShadowStrength.value = 0.0;
      this.lastDrawCalls = 0;
      this.lastPassMs = 0;
      this.lastSkipped = true;
      return;
    }

    const t0 = performance.now();

    // Update light camera direction from active sun angles.
    const azRad = THREE.MathUtils.degToRad(angles.sunAzimuth);
    const elRad = THREE.MathUtils.degToRad(angles.sunElevation);
    const cosEl = Math.cos(elRad);
    this.sunDir.set(
      cosEl * Math.sin(azRad),
      Math.sin(elRad),
      cosEl * Math.cos(azRad),
    ).normalize();

    // Shift frustum center slightly down-sun along ground plane so low Golden Hour shadows fit tightly.
    this.sunHoriz.set(this.sunDir.x, 0, this.sunDir.z);
    const hLen = this.sunHoriz.length();
    if (hLen > 1e-4) {
      this.sunHoriz.divideScalar(hLen);
    } else {
      this.sunHoriz.set(0, 0, 1);
    }
    const shiftMag = computeHeroShadowGroundShift(angles.sunElevation);
    this.focusCenter.copy(carGroup.position).addScaledVector(this.sunHoriz, -shiftMag);

    // Build orthonormal light basis and snap XY center to exact texel increments.
    this.lightForward.copy(this.sunDir).negate();
    const upRef = Math.abs(this.sunDir.y) > 0.99 ? this.altUp : this.worldUp;
    this.lightRight.crossVectors(this.lightForward, upRef).normalize();
    this.lightUp.crossVectors(this.lightRight, this.lightForward).normalize();

    snapOrthoLightCenter(
      this.focusCenter,
      this.lightRight,
      this.lightUp,
      this.halfExtent,
      this.mapSize,
      this.snappedCenter,
    );

    this.lightCamera.position.copy(this.snappedCenter).addScaledVector(this.sunDir, HERO_SHADOW_CAM_DISTANCE);
    this.lightCamera.up.copy(upRef);
    this.lightCamera.lookAt(this.snappedCenter);
    this.lightCamera.updateMatrixWorld(true);

    // Compute world -> [0, 1] UV/depth texture projection matrix.
    HERO_SHADOW_UNIFORMS.uHeroShadowMatrix.value
      .multiplyMatrices(BIAS_MATRIX, this.lightCamera.projectionMatrix)
      .multiply(this.lightCamera.matrixWorldInverse);

    // Sync car root transform and consolidated body/wheels caster poses.
    this.carRoot.position.copy(carGroup.position);
    this.carRoot.quaternion.copy(carGroup.quaternion);
    this.carRoot.updateMatrixWorld(true);

    this.syncBodyGeometry(softBodyDirty);

    let calls = 1; // bodyMesh
    if (this.wheelsMesh && wheelHubs.length === PLAYER_WHEEL_SPECS.length && wheelSpins.length === PLAYER_WHEEL_SPECS.length) {
      carGroup.updateMatrixWorld(true);
      this.invRootMatrix.copy(carGroup.matrixWorld).invert();
      for (let i = 0; i < PLAYER_WHEEL_SPECS.length; i++) {
        const spin = wheelSpins[i];
        this.tmpWheelMat.multiplyMatrices(this.invRootMatrix, spin.matrixWorld);
        if (PLAYER_WHEEL_SPECS[i].mirrored) {
          this.tmpWheelMat.multiply(this.tmpMirrorMat);
        }
        this.wheelsMesh.setMatrixAt(i, this.tmpWheelMat);
      }
      this.wheelsMesh.instanceMatrix.needsUpdate = true;
      calls += 1;
    }

    // Smooth horizon fade near 0°..3° elevation so shadow never pops at sunrise/sunset.
    const elFade = THREE.MathUtils.smoothstep(angles.sunElevation, 0.0, 3.0);
    HERO_SHADOW_UNIFORMS.uHeroShadowStrength.value = THREE.MathUtils.clamp(l.shadowDarkness, 0, 1) * elFade;

    // Render offscreen depth pass WITHOUT triggering or clearing the cached static city shadow map!
    const prevTarget = renderer.getRenderTarget();
    const prevNeedsUpdate = renderer.shadowMap.needsUpdate;
    const prevAutoClear = renderer.autoClear;

    renderer.shadowMap.needsUpdate = false;
    renderer.setRenderTarget(this.renderTarget);
    renderer.autoClear = true;
    renderer.clear(false, true, false);
    renderer.render(this.shadowScene, this.lightCamera);

    renderer.setRenderTarget(prevTarget);
    renderer.autoClear = prevAutoClear;
    renderer.shadowMap.needsUpdate = prevNeedsUpdate;

    this.lastDrawCalls = calls;
    this.lastPassMs = performance.now() - t0;
    this.lastSkipped = false;
  }

  dispose(): void {
    this.clearCasters();
    this.shadowScene.remove(this.carRoot);
    this.depthMaterial.dispose();
    this.depthTexture.dispose();
    this.renderTarget.dispose();
    if (HERO_SHADOW_UNIFORMS.uHeroShadowMap.value === this.depthTexture) {
      HERO_SHADOW_UNIFORMS.uHeroShadowMap.value = null;
    }
    HERO_SHADOW_UNIFORMS.uHeroShadowStrength.value = 0.0;
  }
}
