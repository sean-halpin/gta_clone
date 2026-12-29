import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import * as THREE from 'three';
import { DriverViewController } from '../src/camera/driverView';
import { VehicleCameraRig } from '../src/physics/vehicleCamera';
import { CITY_CONFIG, resetCityConfig } from '../src/config/cityConfig';

function makeCam(): THREE.PerspectiveCamera {
  return new THREE.PerspectiveCamera(50, 16 / 9, 0.5, 3000);
}

function stepDriver(
  view: DriverViewController,
  cam: THREE.PerspectiveCamera,
  opts: {
    dt?: number;
    y?: number;
    vy?: number;
    vz?: number;
    orbitX?: number;
    orbitY?: number;
    lookBack?: boolean;
    carQuat?: THREE.Quaternion;
    eyeLocal?: THREE.Vector3;
  } = {},
): void {
  const dt = opts.dt ?? 1 / 60;
  const q = opts.carQuat ?? new THREE.Quaternion();
  const carPos = new THREE.Vector3(0, opts.y ?? 0.3, 0);
  const carVel = new THREE.Vector3(0, opts.vy ?? 0, opts.vz ?? 0);
  const eye = opts.eyeLocal ?? new THREE.Vector3(-0.36, 0.306, -0.27);
  view.update(
    cam,
    dt,
    carPos,
    q,
    carVel,
    false,
    opts.orbitX ?? 0,
    opts.orbitY ?? 0,
    opts.lookBack ?? false,
    eye,
  );
}

describe('Driver cockpit camera', () => {
  beforeEach(() => {
    resetCityConfig();
    CITY_CONFIG.driving.cameraAutoCenterDelay = 0.5;
  });

  afterEach(() => {
    resetCityConfig();
  });

  it('clamps mouse/stick yaw and pitch to the configured cockpit ranges', () => {
    const view = new DriverViewController();
    const cam = makeCam();
    view.addMouseLook(100000, 100000);
    expect(THREE.MathUtils.radToDeg(view.getLookState().lookYaw)).toBeCloseTo(120, 3);
    expect(THREE.MathUtils.radToDeg(view.getLookState().lookPitch)).toBeCloseTo(-25, 3);

    view.addMouseLook(-200000, -200000);
    expect(THREE.MathUtils.radToDeg(view.getLookState().lookYaw)).toBeCloseTo(-120, 3);
    expect(THREE.MathUtils.radToDeg(view.getLookState().lookPitch)).toBeCloseTo(35, 3);

    view.reset();
    for (let i = 0; i < 600; i++) {
      stepDriver(view, cam, { orbitX: 1, orbitY: 0, dt: 1 / 60 });
    }
    expect(THREE.MathUtils.radToDeg(view.getLookState().lookYaw)).toBeCloseTo(120, 2);
    for (let i = 0; i < 600; i++) {
      stepDriver(view, cam, { orbitX: 0, orbitY: -1, dt: 1 / 60 });
    }
    expect(THREE.MathUtils.radToDeg(view.getLookState().lookPitch)).toBeCloseTo(35, 2);
    for (let i = 0; i < 1200; i++) {
      stepDriver(view, cam, { orbitX: 0, orbitY: 1, dt: 1 / 60 });
    }
    expect(THREE.MathUtils.radToDeg(view.getLookState().lookPitch)).toBeCloseTo(-25, 2);
  });

  it('mounts at the chassis-local eye, tightens near plane, and supports R3 look-back cleanly', () => {
    const view = new DriverViewController();
    const cam = makeCam();
    cam.near = 0.5;
    const yawQ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
    const eye = new THREE.Vector3(-0.36, 0.306, -0.27);
    stepDriver(view, cam, { carQuat: yawQ, eyeLocal: eye, orbitX: 0, orbitY: 0 });
    expect(cam.near).toBeCloseTo(CITY_CONFIG.driving.driverNear, 5);
    // Driver View should be well below the normal 0.5m chase near plane.
    expect(cam.near).toBeLessThanOrEqual(0.08);
    const expectedPos = eye.clone().applyQuaternion(yawQ).add(new THREE.Vector3(0, 0.3, 0));
    expect(cam.position.distanceTo(expectedPos)).toBeLessThan(1e-3);

    // Identity chassis: dead ahead is +Z; look-back glances to -Z and returns cleanly.
    view.reset();
    const dir = new THREE.Vector3();
    stepDriver(view, cam, { lookBack: false });
    cam.getWorldDirection(dir);
    expect(dir.z).toBeGreaterThan(0.99);
    stepDriver(view, cam, { lookBack: true });
    cam.getWorldDirection(dir);
    expect(dir.z).toBeLessThan(-0.99);
    stepDriver(view, cam, { lookBack: false });
    cam.getWorldDirection(dir);
    expect(dir.z).toBeGreaterThan(0.99);
    expect(view.getLookState().lookYaw).toBe(0);
  });

  it('pauses auto-recenter while parked or looking, then ramps a zero-overshoot capped spring forward', () => {
    const view = new DriverViewController();
    const cam = makeCam();
    view.addMouseLook(200, 0); // ~0.62 rad yaw
    const initialYaw = view.getLookState().lookYaw;
    expect(initialYaw).toBeGreaterThan(0.2);

    // Parked: never recenters.
    for (let i = 0; i < 180; i++) stepDriver(view, cam, { vz: 0, dt: 1 / 60 });
    expect(view.getLookState().lookYaw).toBeCloseTo(initialYaw, 5);

    // Driving forward: waits for delay before recentering.
    const delayFrames = Math.floor(CITY_CONFIG.driving.cameraAutoCenterDelay * 60) - 2;
    for (let i = 0; i < delayFrames; i++) stepDriver(view, cam, { vz: 18, dt: 1 / 60 });
    expect(view.getLookState().lookYaw).toBeCloseTo(initialYaw, 4);

    const maxTurn = THREE.MathUtils.degToRad(CITY_CONFIG.driving.cameraMaxTurnDegPerSec);
    let minYaw = initialYaw;
    for (let i = 0; i < 180; i++) {
      stepDriver(view, cam, { vz: 18, dt: 1 / 60 });
      const st = view.getLookState();
      expect(st.lookYaw).toBeGreaterThanOrEqual(-1e-4); // zero overshoot past dead-ahead
      expect(Math.abs(st.yawVel)).toBeLessThanOrEqual(maxTurn + 1e-4);
      minYaw = Math.min(minYaw, st.lookYaw);
    }
    expect(minYaw).toBeGreaterThanOrEqual(-1e-4);
    expect(Math.abs(view.getLookState().lookYaw)).toBeLessThan(0.01);
  });

  it('auto-recenters with 30 vs 120 FPS parity', () => {
    const run = (fps: number): number => {
      const view = new DriverViewController();
      const cam = makeCam();
      view.addMouseLook(300, -80);
      const frames = Math.round(2.0 * fps);
      for (let i = 0; i < frames; i++) stepDriver(view, cam, { vz: 18, dt: 1 / fps });
      return view.getLookState().lookYaw;
    };
    const y120 = run(120);
    const y30 = run(30);
    expect(Math.abs(y120 - y30)).toBeLessThan(0.05);
    expect(Math.abs(y120)).toBeLessThan(0.05);
  });

  it('VehicleCameraRig switches Driver/Chase near planes and dampens head shock', () => {
    const rig = new VehicleCameraRig();
    const cam = makeCam();
    const eye = new THREE.Vector3(-0.36, 0.306, -0.27);
    const q = new THREE.Quaternion();
    const carPos = new THREE.Vector3(5, 0.83, 9);
    const inputs = {
      dt: 1 / 60,
      view: 'driver' as const,
      carPos,
      carQuat: q,
      carVel: new THREE.Vector3(0, 2.0, 12),
      speedKmh: 45,
      isReversing: false,
      orbitX: 0,
      orbitY: 0,
      lookBack: false,
      shakeAmp: 0,
      shakePhase: 0,
      buildingSize: 24,
      cellSize: 38,
      driverEyeLocal: eye,
      baseNear: 0.5,
    };
    rig.update(cam, inputs);
    expect(cam.near).toBeCloseTo(CITY_CONFIG.driving.driverNear, 4);
    const headShock = rig.getDriverLookState().headOffsetY;
    expect(Math.abs(headShock)).toBeLessThanOrEqual(0.023);

    // Switching back to Chase restores the normal near plane.
    inputs.view = 'close-chase' as unknown as 'driver';
    rig.update(cam, inputs);
    expect(cam.near).toBeCloseTo(0.5, 4);
  });
});
