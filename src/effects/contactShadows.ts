import * as THREE from 'three';
import { RENDER_ORDER } from '../rendering/renderOrder';
import { PARKED_CAR_BODY_CENTER_Y } from '../vehicle/playerCarSpec';

const MAX_PARKED_SHADOWS = 16;

/**
 * Decoupled, ground-projected, yaw-only soft feathered contact shadows.
 * Never pitches, rolls, floats, or flips with the chassis. Zero per-frame allocations.
 */
export class VehicleContactShadowSystem {
  readonly playerShadow: THREE.Mesh;
  readonly parkedShadows: THREE.InstancedMesh;
  private readonly geom: THREE.PlaneGeometry;
  private readonly mat: THREE.ShaderMaterial;
  private readonly parkedMat: THREE.ShaderMaterial;

  // Reusable scratch objects (zero per-frame allocations)
  private readonly tmpFwd = new THREE.Vector3();
  private readonly tmpUp = new THREE.Vector3();
  private readonly tmpRight = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpScale = new THREE.Vector3(1, 1, 1);
  private readonly tmpMat4 = new THREE.Matrix4();
  private readonly yAxis = new THREE.Vector3(0, 1, 0);
  private readonly parkedOpacities: Float32Array;
  private readonly parkedOpacityAttr: THREE.InstancedBufferAttribute;
  private shadowScale = 1.0;

  constructor(scene: THREE.Scene) {
    // Flat horizontal quad in XZ plane (normal = +Y, width X=2.45m, length Z=5.15m)
    this.geom = new THREE.PlaneGeometry(2.45, 5.15);
    this.geom.rotateX(-Math.PI / 2);

    this.mat = this.createShadowMaterial(false);
    this.playerShadow = new THREE.Mesh(this.geom, this.mat);
    this.playerShadow.name = 'player-ground-contact-shadow';
    this.playerShadow.visible = false;
    this.playerShadow.frustumCulled = false;
    this.playerShadow.renderOrder = RENDER_ORDER.INFINITE_GROUND + 2;

    this.parkedOpacities = new Float32Array(MAX_PARKED_SHADOWS);
    this.parkedOpacities.fill(1);
    this.parkedOpacityAttr = new THREE.InstancedBufferAttribute(this.parkedOpacities, 1);
    this.parkedOpacityAttr.setUsage(THREE.DynamicDrawUsage);

    const parkedGeom = this.geom.clone();
    parkedGeom.setAttribute('aInstanceOpacity', this.parkedOpacityAttr);
    this.parkedMat = this.createShadowMaterial(true);
    this.parkedShadows = new THREE.InstancedMesh(parkedGeom, this.parkedMat, MAX_PARKED_SHADOWS);
    this.parkedShadows.name = 'dynamic-parked-car-shadows';
    this.parkedShadows.count = 0;
    this.parkedShadows.frustumCulled = false;
    this.parkedShadows.renderOrder = RENDER_ORDER.INFINITE_GROUND + 2;

    scene.add(this.playerShadow, this.parkedShadows);
  }

  private createShadowMaterial(instanced: boolean): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      uniforms: {
        uOpacity: { value: 0.60 },
      },
      vertexShader: /* glsl */ `
        ${instanced ? 'attribute float aInstanceOpacity;' : ''}
        varying vec2 vUv;
        varying float vInstOp;
        void main() {
          vUv = uv;
          vInstOp = ${instanced ? 'aInstanceOpacity' : '1.0'};
          vec4 wp = vec4(position, 1.0);
          #ifdef USE_INSTANCING
            wp = instanceMatrix * wp;
          #endif
          gl_Position = projectionMatrix * modelViewMatrix * wp;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uOpacity;
        varying vec2 vUv;
        varying float vInstOp;
        void main() {
          // Grounded rounded-box underbody AO matching the 2.15m x 4.63m coupe + 4 tight tire contact cores.
          vec2 p = (vUv - 0.5) * 2.0;
          // Metric local XZ matching 2.45m x 5.15m quad (half-extents 1.225m x 2.575m).
          vec2 m = vec2(abs(p.x) * 1.225, abs(p.y) * 2.575);
          // Rounded-box SDF for chassis footprint (keeps front/rear bumper corners grounded).
          vec2 bHalf = vec2(0.84, 1.98);
          float rCorner = 0.28;
          vec2 q = m - bHalf + vec2(rCorner);
          float boxSdf = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - rCorner;
          float core = 1.0 - smoothstep(-0.08, 0.28, boxSdf);
          float soft = 1.0 - smoothstep(-0.18, 0.52, boxSdf);
          // Tight dark tire contact pad + softer ambient skirt at (±0.905m X, ±1.38m Z).
          vec2 td = (m - vec2(0.905, 1.38)) / vec2(0.22, 0.42);
          float tireDist = length(td);
          float tireCore = 1.0 - smoothstep(0.08, 0.62, tireDist);
          float tireSkirt = 1.0 - smoothstep(0.22, 1.0, tireDist);
          float bodyA = core * 0.72 + soft * 0.28;
          float tireA = tireCore * 1.28 + tireSkirt * 0.32;
          float a = clamp(max(bodyA, tireA), 0.0, 1.0) * uOpacity * vInstOp;
          if (a < 0.005) discard;
          gl_FragColor = vec4(0.012, 0.015, 0.022, a);
        }
      `,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -3,
    });
  }

  private computeProjection(
    carPos: THREE.Vector3,
    carQuat: THREE.Quaternion,
    groundY: number,
    restCenterY: number,
    outPos: THREE.Vector3,
    outQuat: THREE.Quaternion,
    outScale: THREE.Vector3,
  ): number {
    this.tmpFwd.set(0, 0, 1).applyQuaternion(carQuat);
    this.tmpUp.set(0, 1, 0).applyQuaternion(carQuat);

    // Yaw-only projection onto XZ with near-vertical fallback (never snaps or NaNs).
    const horizLenSq = this.tmpFwd.x * this.tmpFwd.x + this.tmpFwd.z * this.tmpFwd.z;
    let yaw: number;
    if (horizLenSq >= 0.05) {
      yaw = Math.atan2(this.tmpFwd.x, this.tmpFwd.z);
    } else {
      const upSq = this.tmpUp.x * this.tmpUp.x + this.tmpUp.z * this.tmpUp.z;
      if (upSq >= 0.05) {
        yaw = Math.atan2(this.tmpUp.x, this.tmpUp.z);
      } else {
        this.tmpRight.set(1, 0, 0).applyQuaternion(carQuat);
        yaw = Math.atan2(this.tmpRight.x, this.tmpRight.z);
      }
    }

    const clearance = Math.max(0, carPos.y - restCenterY - groundY);
    const heightFade = Math.max(0, 1.0 - clearance / 2.5);
    const expand = 1.0 + Math.min(1.0, clearance / 2.5) * 0.35;

    // Narrow lateral width subtly when resting on a side door; keep centered when inverted.
    const upAbs = Math.abs(this.tmpUp.y);
    const widthRollFactor = 0.72 + 0.28 * upAbs;

    outPos.set(carPos.x, groundY + 0.018, carPos.z);
    outQuat.setFromAxisAngle(this.yAxis, yaw);
    const s = this.shadowScale;
    outScale.set(expand * widthRollFactor * s, 1, expand * s);
    return heightFade;
  }

  /** Live-tunable contact-shadow footprint scale (shared by player and dynamic parked shadows). */
  setShadowScale(scale: number): void {
    this.shadowScale = Math.max(0.5, Math.min(1.6, Number.isFinite(scale) ? scale : 1));
  }

  getDebugInfo() {
    return {
      playerVisible: this.playerShadow.visible,
      playerOpacity: this.mat.uniforms.uOpacity.value as number,
      parkedCount: this.parkedShadows.count,
      parkedOpacity: this.parkedMat.uniforms.uOpacity.value as number,
      shadowScale: this.shadowScale,
      playerPosition: this.playerShadow.position.toArray() as [number, number, number],
    };
  }

  updatePlayer(
    visible: boolean,
    carPos: THREE.Vector3,
    carQuat: THREE.Quaternion,
    groundY: number,
    baseOpacity = 0.60,
  ): void {
    this.mat.uniforms.uOpacity.value = baseOpacity;
    if (!visible || !Number.isFinite(carPos.x) || !Number.isFinite(carPos.y) || !Number.isFinite(carPos.z)) {
      this.playerShadow.visible = false;
      return;
    }
    const fade = this.computeProjection(
      carPos,
      carQuat,
      groundY,
      PARKED_CAR_BODY_CENTER_Y,
      this.playerShadow.position,
      this.playerShadow.quaternion,
      this.playerShadow.scale,
    );
    this.playerShadow.visible = fade > 0.01;
    this.mat.uniforms.uOpacity.value = baseOpacity * fade;
  }

  beginParkedFrame(baseOpacity = 0.60): void {
    this.parkedMat.uniforms.uOpacity.value = baseOpacity;
    this.parkedShadows.count = 0;
  }

  pushParked(carPos: THREE.Vector3, carQuat: THREE.Quaternion, groundY: number): void {
    const idx = this.parkedShadows.count;
    if (idx >= MAX_PARKED_SHADOWS) return;
    if (!Number.isFinite(carPos.x) || !Number.isFinite(carPos.y) || !Number.isFinite(carPos.z)) return;
    const fade = this.computeProjection(
      carPos,
      carQuat,
      groundY,
      PARKED_CAR_BODY_CENTER_Y,
      this.tmpPos,
      this.tmpQuat,
      this.tmpScale,
    );
    if (fade <= 0.01) return;
    this.tmpMat4.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
    this.parkedShadows.setMatrixAt(idx, this.tmpMat4);
    this.parkedOpacities[idx] = fade;
    this.parkedShadows.count = idx + 1;
  }

  endParkedFrame(): void {
    if (this.parkedShadows.count > 0) {
      this.parkedShadows.instanceMatrix.needsUpdate = true;
      this.parkedOpacityAttr.needsUpdate = true;
    }
  }

  dispose(): void {
    this.playerShadow.parent?.remove(this.playerShadow);
    this.parkedShadows.parent?.remove(this.parkedShadows);
    this.geom.dispose();
    this.parkedShadows.geometry.dispose();
    this.mat.dispose();
    this.parkedMat.dispose();
  }
}
