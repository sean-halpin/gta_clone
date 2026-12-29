import { describe, expect, it, beforeEach } from 'vitest';
import * as THREE from 'three';
import { VehicleCameraRig, wrapAngle } from '../src/physics/vehicleCamera';
import { CITY_CONFIG, resetCityConfig } from '../src/config/cityConfig';

function makeCam(): THREE.PerspectiveCamera {
  return new THREE.PerspectiveCamera(50, 16 / 9, 0.5, 3000);
}

describe('AAA VehicleCameraRig', () => {
  beforeEach(() => {
    resetCityConfig();
    CITY_CONFIG.driving.cameraAutoCenterDelay = 0;
  });

  it('locks turn sign across ±180° branch cut without hunting when target oscillates', () => {
    const rig = new VehicleCameraRig();
    const cam = makeCam();
    rig.resetBehind(new THREE.Quaternion()); // yaw = 0

    // Oscillate car heading between +179° and -179° while driving forward
    let prevSign = 0;
    let flips = 0;
    for (let i = 0; i < 40; i++) {
      const yawDeg = i % 2 === 0 ? 179 : -179;
      const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), THREE.MathUtils.degToRad(yawDeg));
      const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(q);
      const prevYaw = rig.getCurrentYaw();
      rig.update(cam, {
        dt: 1 / 60,
        view: 'close-chase',
        carPos: new THREE.Vector3(0, 0.75, 0),
        carQuat: q,
        carVel: fwd.multiplyScalar(15),
        carAngVelY: 0,
        speedKmh: 54,
        isReversing: false,
        orbitX: 0,
        orbitY: 0,
        lookBack: false,
        shakeAmp: 0,
        shakePhase: 0,
        buildingSize: 24,
        cellSize: 38,
      });
      const delta = wrapAngle(rig.getCurrentYaw() - prevYaw);
      if (Math.abs(delta) > 0.002) {
        const s = Math.sign(delta);
        if (prevSign !== 0 && s !== prevSign) flips += 1;
        prevSign = s;
      }
    }
    expect(flips).toBe(0);
  });

  it('holds forward alignment with zero 180° snap during rapid Forward -> Reverse -> Forward', () => {
    const rig = new VehicleCameraRig();
    const cam = makeCam();
    const q = new THREE.Quaternion();
    rig.resetBehind(q);

    for (let i = 0; i < 90; i++) {
      const vZ = i < 30 ? 12 : i < 60 ? -8 : 12;
      const prevYaw = rig.getCurrentYaw();
      rig.update(cam, {
        dt: 1 / 60,
        view: 'close-chase',
        carPos: new THREE.Vector3(0, 0.75, 0),
        carQuat: q,
        carVel: new THREE.Vector3(0, 0, vZ),
        carAngVelY: 0,
        speedKmh: Math.abs(vZ) * 3.6,
        isReversing: vZ < 0,
        orbitX: 0,
        orbitY: 0,
        lookBack: false,
        shakeAmp: 0,
        shakePhase: 0,
        buildingSize: 24,
        cellSize: 38,
      });
      const stepDeg = Math.abs(THREE.MathUtils.radToDeg(wrapAngle(rig.getCurrentYaw() - prevYaw)));
      expect(stepDeg).toBeLessThan(3.0);
    }
    expect(Math.abs(wrapAngle(rig.getCurrentYaw()))).toBeLessThan(0.1);
  });

  it('caps angular velocity strictly below cameraMaxTurnDegPerSec during 4 rad/s donuts', () => {
    CITY_CONFIG.driving.cameraMaxTurnDegPerSec = 130;
    const maxRad = THREE.MathUtils.degToRad(130);
    const rig = new VehicleCameraRig();
    const cam = makeCam();
    rig.resetBehind(new THREE.Quaternion());

    let yaw = 0;
    for (let i = 0; i < 120; i++) {
      yaw += 4.0 / 60; // violent 4 rad/s spinout
      const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
      rig.update(cam, {
        dt: 1 / 60,
        view: 'close-chase',
        carPos: new THREE.Vector3(0, 0.75, 0),
        carQuat: q,
        carVel: new THREE.Vector3(2, 0, 2),
        carAngVelY: 4.0,
        speedKmh: 10,
        isReversing: false,
        orbitX: 0,
        orbitY: 0,
        lookBack: false,
        shakeAmp: 0,
        shakePhase: 0,
        buildingSize: 24,
        cellSize: 38,
      });
      expect(Math.abs(rig.getCurrentYawVel())).toBeLessThanOrEqual(maxRad + 1e-4);
    }
  });

  it('is framerate-independent between 60 frames at 1/120s and 15 frames at 1/30s', () => {
    const run = (fps: number, frames: number): number => {
      const rig = new VehicleCameraRig();
      const cam = makeCam();
      rig.resetBehind(new THREE.Quaternion());
      const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), THREE.MathUtils.degToRad(75));
      const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(q);
      for (let i = 0; i < frames; i++) {
        rig.update(cam, {
          dt: 1 / fps,
          view: 'close-chase',
          carPos: new THREE.Vector3(0, 0.75, 0),
          carQuat: q,
          carVel: fwd.clone().multiplyScalar(18),
          carAngVelY: 0,
          speedKmh: 65,
          isReversing: false,
          orbitX: 0,
          orbitY: 0,
          lookBack: false,
          shakeAmp: 0,
          shakePhase: 0,
          buildingSize: 24,
          cellSize: 38,
        });
      }
      return rig.getCurrentYaw();
    };

    const y120 = run(120, 60);
    const y30 = run(30, 15);
    expect(Math.abs(wrapAngle(y120 - y30))).toBeLessThan(0.06);
  });
});
