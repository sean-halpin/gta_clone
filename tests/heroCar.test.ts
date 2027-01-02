import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import sportCoupeSrc from '../src/world/sportCoupe.ts?raw';
import infiniteGroundSrc from '../src/world/infiniteGround.ts?raw';
import heroShadowSrc from '../src/lighting/heroVehicleShadow.ts?raw';
import {
  HERO_MATERIAL_SLOTS,
  createFallbackHeroCarModel,
  loadHeroCarModel,
  resolveHeroMaterialSlotMapping,
  type LoadedHeroCarModel,
} from '../src/vehicle/carModelLoader';
import {
  PLAYER_WHEEL_POSITIONS,
  PLAYER_WHEEL_RADIUS,
  PLAYER_WHEEL_WIDTH,
  PLAYER_WHEEL_SPECS,
  PLAYER_WHEEL_TRACK_HALF,
  PLAYER_WHEEL_WIDEN_OFFSET,
  PLAYER_REST_WHEEL_CENTER_LOCAL_Y,
  computePlayerDriverEyeMeshLocal,
} from '../src/vehicle/playerCarSpec';
import {
  SPORT_COUPE_PART,
  createHeroCarGlassMaterial,
  createSportCoupeMaterial,
  getSportCoupeLightUniforms,
} from '../src/world/sportCoupe';
import { DriveModeController } from '../src/physics/driveController';
import { DEFAULT_CITY_CONFIG } from '../src/world/config';
import { CITY_CONFIG, resetCityConfig } from '../src/config/cityConfig';

describe('Hero sport coupe GLB player vehicle', () => {
  beforeEach(() => {
    resetCityConfig();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('maps all 16 GLB material slots onto the shared PBR materials with coordinate-mapped light corners', () => {
    expect(HERO_MATERIAL_SLOTS.length).toBe(16);
    for (const slot of HERO_MATERIAL_SLOTS) {
      const mapping = resolveHeroMaterialSlotMapping(slot, 0.5);
      expect(mapping).not.toBeNull();
      expect(['sport-coupe-v3', 'hero-car-glass-v1']).toContain(mapping!.material);
    }
    expect(resolveHeroMaterialSlotMapping('body_paint')).toEqual({
      material: 'sport-coupe-v3',
      partId: SPORT_COUPE_PART.PAINT,
    });
    expect(resolveHeroMaterialSlotMapping('glass_tinted')).toEqual({ material: 'hero-car-glass-v1' });
    expect(resolveHeroMaterialSlotMapping('glass_clear_lens')).toEqual({ material: 'hero-car-glass-v1' });
    expect(resolveHeroMaterialSlotMapping('brake_caliper')).toEqual({
      material: 'sport-coupe-v3',
      partId: SPORT_COUPE_PART.CALIPER,
    });
    expect(resolveHeroMaterialSlotMapping('mirror_glass')).toEqual({
      material: 'sport-coupe-v3',
      partId: SPORT_COUPE_PART.CHROME,
    });

    // Engine +X is the left side; GLB headlight_FL sits at -X (engine FR), etc.
    expect(resolveHeroMaterialSlotMapping('headlight_FL', -0.54)).toEqual({
      material: 'sport-coupe-v3',
      partId: SPORT_COUPE_PART.HEADLIGHT_FR,
      corner: 'FR',
    });
    expect(resolveHeroMaterialSlotMapping('headlight_FR', 0.54)).toEqual({
      material: 'sport-coupe-v3',
      partId: SPORT_COUPE_PART.HEADLIGHT_FL,
      corner: 'FL',
    });
    expect(resolveHeroMaterialSlotMapping('taillight_RL', -0.5)).toEqual({
      material: 'sport-coupe-v3',
      partId: SPORT_COUPE_PART.TAILLIGHT_RR,
      corner: 'RR',
    });
    expect(resolveHeroMaterialSlotMapping('taillight_RR', 0.5)).toEqual({
      material: 'sport-coupe-v3',
      partId: SPORT_COUPE_PART.TAILLIGHT_RL,
      corner: 'RL',
    });
  });

  it('exposes shared light-break/brake uniforms and a single-pass transparent glass material', () => {
    const mat = createSportCoupeMaterial();
    const uniforms = getSportCoupeLightUniforms(mat);
    expect(uniforms).toBeDefined();
    expect(uniforms!.uCarLightIntact.value.toArray()).toEqual([1, 1, 1, 1]);
    expect(uniforms!.uCarBrake.value).toBe(0);
    uniforms!.uCarLightIntact.value.set(0, 1, 1, 0);
    uniforms!.uCarBrake.value = 1;
    expect(getSportCoupeLightUniforms(mat)!.uCarLightIntact.value.toArray()).toEqual([0, 1, 1, 0]);
    expect(mat.customProgramCacheKey()).toBe('sport-coupe-v3');
    mat.dispose();

    const glass = createHeroCarGlassMaterial();
    expect(glass.transparent).toBe(true);
    expect(glass.forceSinglePass).toBe(true);
    expect(glass.depthWrite).toBe(false);
    expect(glass.customProgramCacheKey()).toBe('hero-car-glass-v1');
    glass.dispose();
  });

  it('reconciles Jolt wheel settings with widened hero anchors and radius/width constants', () => {
    expect(PLAYER_WHEEL_RADIUS).toBeCloseTo(0.34, 4);
    expect(PLAYER_WHEEL_WIDTH).toBeCloseTo(0.25, 4);
    expect(PLAYER_WHEEL_WIDEN_OFFSET).toBeCloseTo(0.125, 5);
    expect(PLAYER_WHEEL_TRACK_HALF).toBeCloseTo(0.905, 5);
    expect(PLAYER_WHEEL_POSITIONS).toEqual([
      [-0.905, -0.02, 1.38, true],
      [0.905, -0.02, 1.38, true],
      [-0.905, -0.02, -1.38, false],
      [0.905, -0.02, -1.38, false],
    ]);
    // Driver eye derived from GLB steering/seat/roofline layout (LHD X=-0.36).
    const eye = computePlayerDriverEyeMeshLocal(1.4394);
    expect(eye[0]).toBeCloseTo(-0.36, 5);
    expect(eye[1]).toBeCloseTo(1.1394, 4);
    expect(eye[2]).toBeCloseTo(-0.24, 5);
  });

  it('falls back to the procedural player coupe in Node/headless environments and disposes cleanly', async () => {
    const model = await loadHeroCarModel();
    expect(model.source).toBe('fallback');
    expect(model.glass).toBeNull();
    expect(model.metrics.materialSlots).toEqual([...HERO_MATERIAL_SLOTS]);
    expect(Object.keys(model.wheels).sort()).toEqual(['FL', 'FR', 'RL', 'RR']);
    expect(model.wheels.FR.anchor.toArray()).toEqual([-0.905, 0.335, 1.38]);
    expect(model.wheels.FL.anchor.toArray()).toEqual([0.905, 0.335, 1.38]);
    expect(model.wheels.RR.anchor.toArray()).toEqual([-0.905, 0.335, -1.38]);
    expect(model.wheels.RL.anchor.toArray()).toEqual([0.905, 0.335, -1.38]);
    expect(model.metrics.meshOffsetY).toBeCloseTo(-0.735, 4);
    for (const slot of ['FR', 'FL', 'RR', 'RL'] as const) {
      expect(model.wheels[slot].spin.getAttribute('aCarPart')).toBeDefined();
      expect(model.wheels[slot].caliper.getAttribute('aCarPart')).toBeDefined();
    }
    // Fallback model exposes the same 10 detachable panels + steering wheel rig as the GLB path.
    expect(model.metrics.detachablePartIds.length).toBeGreaterThanOrEqual(8);
    expect(model.metrics.hasSteeringWheel).toBe(true);
    expect(model.steeringWheel).toBeTruthy();
    expect(model.steeringWheel!.geometry.getAttribute('position').count).toBeGreaterThan(0);
    expect(model.parts && Object.keys(model.parts).length).toBeGreaterThanOrEqual(8);
    expect(() => model.dispose()).not.toThrow();
    expect(() => model.dispose()).not.toThrow();
  });

  it('mounts steering wheel + detachable part meshes and drives steering wheel from the road-wheel steer source', () => {
    const addEventListener = vi.fn();
    const removeEventListener = vi.fn();
    (globalThis as unknown as { window?: unknown }).window = { addEventListener, removeEventListener };
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(70, 1, 0.5, 1000);
    const controller = new DriveModeController(scene, camera, DEFAULT_CITY_CONFIG);
    try {
      const fallback = createFallbackHeroCarModel();
      const privateCtrl = controller as unknown as {
        replaceHeroModel(m: LoadedHeroCarModel): void;
        syncSteeringWheelFromSteerAngle(a: number): void;
        getHeroSceneDebugInfo(): {
          steeringWheel: {
            present: boolean;
            pivotPos: [number, number, number] | null;
            rotationY: number;
            ratio: number;
          };
          parts: string[];
        };
      };
      privateCtrl.replaceHeroModel(fallback);
      const info = privateCtrl.getHeroSceneDebugInfo();
      expect(info.steeringWheel.present).toBe(true);
      expect(info.steeringWheel.ratio).toBeCloseTo(CITY_CONFIG.driving.steeringWheelRatio, 5);
      expect(info.steeringWheel.pivotPos![0]).toBeCloseTo(-0.36, 4);
      expect(info.steeringWheel.pivotPos![1]).toBeCloseTo(0.905 - 0.735, 4);
      expect(info.steeringWheel.pivotPos![2]).toBeCloseTo(0.34, 4);
      expect(controller.carGroup.getObjectByName('player-steering-wheel-pivot')).toBeTruthy();
      expect(controller.carGroup.getObjectByName('player-steering-wheel-mesh')).toBeTruthy();
      expect(info.parts.length).toBeGreaterThanOrEqual(8);

      const steerRad = 0.35;
      privateCtrl.syncSteeringWheelFromSteerAngle(steerRad);
      const after = privateCtrl.getHeroSceneDebugInfo();
      expect(after.steeringWheel.rotationY).toBeCloseTo(steerRad * CITY_CONFIG.driving.steeringWheelRatio, 5);
      // Wheel spins around the steering-column local Y axis (rim lies in local X-Z plane).
      const pivot = controller.carGroup.getObjectByName('player-steering-wheel-pivot')!;
      const baseQ = new THREE.Quaternion().fromArray(fallback.steeringWheel!.pivotQuaternion);
      const expectedQ = baseQ.clone().multiply(
        new THREE.Quaternion().setFromAxisAngle(
          new THREE.Vector3(0, 1, 0),
          steerRad * CITY_CONFIG.driving.steeringWheelRatio,
        ),
      );
      expect(Math.abs(pivot.quaternion.dot(expectedQ))).toBeCloseTo(1, 4);
      // A rim point rotates around the tilted steering column (not world Y).
      const rimPoint = new THREE.Vector3(0.17, 0, 0).applyQuaternion(pivot.quaternion);
      const expectedRim = new THREE.Vector3(0.17, 0, 0).applyQuaternion(expectedQ);
      expect(rimPoint.distanceTo(expectedRim)).toBeLessThan(1e-4);
      // Column axis (local +Y) is unchanged by spin about local Y.
      const localY = new THREE.Vector3(0, 1, 0).applyQuaternion(pivot.quaternion);
      const baseY = new THREE.Vector3(0, 1, 0).applyQuaternion(baseQ);
      expect(localY.dot(baseY)).toBeCloseTo(1, 4);
      // Fallback rim geometry must lie in the local X-Z plane (normal = local Y) like the GLB.
      const bb = fallback.steeringWheel!.geometry.boundingBox!;
      expect(bb.max.x - bb.min.x).toBeGreaterThan(0.3);
      expect(bb.max.z - bb.min.z).toBeGreaterThan(0.3);
      expect(bb.max.y - bb.min.y).toBeLessThan(0.12);
    } finally {
      controller.dispose();
      delete (globalThis as unknown as { window?: unknown }).window;
    }
  });

  it('routes the Directional Impact Tester through panel damage so repeated Fire Impact hits bend then detach a panel', () => {
    const addEventListener = vi.fn();
    const removeEventListener = vi.fn();
    (globalThis as unknown as { window?: unknown }).window = { addEventListener, removeEventListener };
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(70, 1, 0.5, 1000);
    const controller = new DriveModeController(scene, camera, DEFAULT_CITY_CONFIG);
    try {
      const before = controller.getVehicleDamageDebugInfo();
      expect(before.parts.length).toBeGreaterThanOrEqual(8);
      controller.fireDirectionalImpact();
      const after1 = controller.getVehicleDamageDebugInfo();
      const bent = after1.parts.filter((p) => p.bent && !p.detached);
      expect(bent.length).toBeGreaterThan(0);
      controller.fireDirectionalImpact();
      const after2 = controller.getVehicleDamageDebugInfo();
      expect(after2.parts.some((p) => p.detached)).toBe(true);
    } finally {
      controller.dispose();
      delete (globalThis as unknown as { window?: unknown }).window;
    }
  });

  it('bends then detaches every body panel (bumpers, hood, boot, doors, fenders, quarters) on repeated hits', () => {
    const addEventListener = vi.fn();
    const removeEventListener = vi.fn();
    (globalThis as unknown as { window?: unknown }).window = { addEventListener, removeEventListener };
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(70, 1, 0.5, 1000);
    const controller = new DriveModeController(scene, camera, DEFAULT_CITY_CONFIG);
    try {
      const ids = controller.getVehicleDamageDebugInfo().parts.map((p) => p.id);
      expect(ids.length).toBe(10);
      for (const id of ids) {
        const r1 = controller.debugApplyPartImpact('player', id, 25);
        expect(r1?.bent).toEqual([id]);
        const r2 = controller.debugApplyPartImpact('player', id, 70);
        expect(r2?.detached).toEqual([id]);
        const st = controller.getVehicleDamageDebugInfo().parts.find((p) => p.id === id)!;
        expect(st.detached).toBe(true);
        expect(st.detachCount).toBe(1);
      }
      const info = controller.getVehicleDamageDebugInfo();
      expect(info.parts.every((p) => p.detached && p.detachCount === 1)).toBe(true);
      controller.repairCar();
      const repaired = controller.getVehicleDamageDebugInfo();
      expect(repaired.parts.every((p) => !p.bent && !p.detached)).toBe(true);
    } finally {
      controller.dispose();
      delete (globalThis as unknown as { window?: unknown }).window;
    }
  });

  it('mounts the 4 hub/spin/caliper hierarchies with mirrored -X wrappers and symmetric forward spin', () => {
    const addEventListener = vi.fn();
    const removeEventListener = vi.fn();
    (globalThis as unknown as { window?: unknown }).window = { addEventListener, removeEventListener };

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(70, 1, 0.5, 1000);
    const controller = new DriveModeController(scene, camera, DEFAULT_CITY_CONFIG);
    try {
      const fallback = createFallbackHeroCarModel();
      const glass = new THREE.PlaneGeometry(1.2, 0.6);
      glass.translate(0, 1.05, 0.2);
      const wheels = {} as LoadedHeroCarModel['wheels'];
      for (const spec of PLAYER_WHEEL_SPECS) {
        const src = fallback.wheels[spec.slot];
        wheels[spec.slot] = {
          ...src,
          anchor: new THREE.Vector3(spec.x, 0.34, spec.z),
          mirrored: spec.mirrored,
        };
      }
      const synthetic: LoadedHeroCarModel = {
        source: 'glb',
        chassis: fallback.chassis,
        glass,
        wheels,
        metrics: {
          ...fallback.metrics,
          source: 'glb',
          wheelRadius: 0.34,
          meshOffsetY: -0.833,
          wheelAnchors: {
            FR: [-0.905, 0.34, 1.38],
            FL: [0.905, 0.34, 1.38],
            RR: [-0.905, 0.34, -1.38],
            RL: [0.905, 0.34, -1.38],
          },
        },
        dispose(): void {
          fallback.chassis.dispose();
          fallback.wheels.FR.spin.dispose();
          fallback.wheels.FR.caliper.dispose();
          glass.dispose();
        },
      };

      const privateCtrl = controller as unknown as {
        replaceHeroModel(m: LoadedHeroCarModel): void;
        getHeroSceneDebugInfo(): {
          source: string;
          carMeshName: string;
          glassMeshName: string;
          meshOffsetAbs: number;
          softBodyMeshOffsetY: number | null;
          hubs: Array<{
            hubName: string;
            hubPos: [number, number, number];
            spinName: string;
            spinWrapRotY: number;
            caliperWrapRotY: number;
          }>;
        };
      };
      privateCtrl.replaceHeroModel(synthetic);
      const debug = privateCtrl.getHeroSceneDebugInfo();
      expect(debug.source).toBe('glb');
      expect(debug.carMeshName).toBe('player-hero-coupe');
      expect(debug.glassMeshName).toBe('player-hero-glass');
      expect(debug.meshOffsetAbs).toBeCloseTo(0.833, 4);
      expect(debug.softBodyMeshOffsetY).toBeCloseTo(-0.833, 4);
      expect(debug.hubs.map((h) => h.hubName)).toEqual([
        'wheelHub_FR',
        'wheelHub_FL',
        'wheelHub_RR',
        'wheelHub_RL',
      ]);
      expect(debug.hubs[0].hubPos[1]).toBeCloseTo(PLAYER_REST_WHEEL_CENTER_LOCAL_Y, 4);

      // -X side wheels/calipers get an inner 180° Y wrapper; +X side stays unrotated
      // (no negative scale). Positive spin.rotation.x must roll the wheel top toward +Z on both sides.
      const spinTheta = 0.4;
      for (const spec of PLAYER_WHEEL_SPECS) {
        const hub = controller.carGroup.getObjectByName(`wheelHub_${spec.slot}`)!;
        const spin = hub.getObjectByName(`wheelSpin_${spec.slot}`)!;
        const spinWrap = spin.children[0];
        const caliperWrap = hub.children.find((c) => c.name.startsWith('wheelCaliperWrap_'))!;
        expect(spinWrap.rotation.y).toBeCloseTo(spec.mirrored ? Math.PI : 0, 5);
        expect(caliperWrap.rotation.y).toBeCloseTo(spec.mirrored ? Math.PI : 0, 5);
        expect(hub.position.x).toBeCloseTo(spec.x, 4);
        expect(Math.abs(hub.position.x)).toBeCloseTo(0.905, 4);
        expect(hub.position.z).toBeCloseTo(spec.z, 4);

        spin.rotation.x = spinTheta;
        spin.updateMatrix();
        const top = new THREE.Vector3(0, PLAYER_WHEEL_RADIUS, 0).applyMatrix4(spin.matrix);
        expect(top.z).toBeGreaterThan(0);
        expect(top.z).toBeCloseTo(Math.sin(spinTheta) * PLAYER_WHEEL_RADIUS, 5);
      }
    } finally {
      controller.dispose();
      delete (globalThis as unknown as { window?: unknown }).window;
    }
  });

  it('enforces hero car realism invariants: clamped alloy rims, clearcoat paint, Fresnel glass, taillight bounce', () => {
    // Alloy rim bloom fix: linear albedo <= 0.72, satin roughness 0.28, metalness 0.88, bloom shoulder
    expect(sportCoupeSrc).toContain('diffuseColor.rgb = vec3( 0.32, 0.34, 0.37 ) * spokeAo;');
    expect(sportCoupeSrc).toContain('roughnessFactor = 0.28;');
    expect(sportCoupeSrc).toContain('metalnessFactor = 0.88;');
    expect(sportCoupeSrc).toContain('bool isEmitter =');

    // Dual-lobe clearcoat paint + procedural NYC license plate
    expect(sportCoupeSrc).toContain('evalNycLicensePlate');
    expect(sportCoupeSrc).toContain('ccFresnel');
    expect(sportCoupeSrc).toContain('rockerAo');
    expect(sportCoupeSrc).toContain('panelGap');

    // Curved Fresnel tinted glass
    expect(sportCoupeSrc).toContain('mix( basePaneAlpha, 0.88, gFresnel )');
    expect(sportCoupeSrc).toContain("mat.customProgramCacheKey = () => 'hero-car-glass-v1'");

    // Taillight ground bounce & discard-free ground
    expect(heroShadowSrc).toContain('sampleHeroTaillightBounce');
    expect(heroShadowSrc).toContain('uHeroTailPos');
    expect(heroShadowSrc).toContain('uHeroTailDir');
    const frag = infiniteGroundSrc.slice(
      infiniteGroundSrc.indexOf('const GROUND_FRAGMENT_SHADER'),
      infiniteGroundSrc.indexOf('export class InfiniteGroundPlane'),
    );
    expect(frag).toContain('microGrain');
    expect(frag).toContain('sampleHeroTaillightBounce');
    expect(frag).not.toMatch(/\bdiscard\b/);
  });
});
