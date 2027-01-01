import * as THREE from 'three';

const PITCH_LIMIT = Math.PI / 2 - 0.02;
const DEFAULT_SPEED = 75;
const MIN_SPEED = 10;
const MAX_SPEED = 450;
const SPRINT_MULTIPLIER = 3.0;
const LOOK_SENSITIVITY = 0.0028;

export interface InspectorCameraOptions {
  moveSpeed?: number;
  sprintMultiplier?: number;
  lookSensitivity?: number;
}

/**
 * Detached 6-DOF no-clip observer camera for Inspector / Frustum View mode.
 * Supports:
 * - WASD / Arrow keys: move in camera-basis horizontal plane
 * - E / Space: fly up, Q / Ctrl: fly down
 * - Shift: fast speed boost
 * - Drag-look (any mouse button on canvas) or Pointer Lock hover look
 * - Mouse wheel: adjust flight speed (10–450 m/s)
 */
export class InspectorCameraController {
  readonly camera: THREE.PerspectiveCamera;
  private readonly domElement: HTMLElement;
  private moveSpeed: number;
  private readonly sprintMultiplier: number;
  private readonly lookSensitivity: number;

  private readonly keys = new Set<string>();
  private readonly forward = new THREE.Vector3();
  private readonly right = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly moveDir = new THREE.Vector3();
  private readonly backOffset = new THREE.Vector3();

  private active = false;
  private dragging = false;
  private lastX = 0;
  private lastY = 0;
  private yaw = 0;
  private pitch = 0;

  constructor(
    aspect: number,
    domElement: HTMLElement,
    options: InspectorCameraOptions = {},
  ) {
    this.camera = new THREE.PerspectiveCamera(65, Math.max(0.1, aspect), 0.5, 4000);
    this.camera.rotation.order = 'YXZ';
    this.domElement = domElement;
    this.moveSpeed = options.moveSpeed ?? DEFAULT_SPEED;
    this.sprintMultiplier = options.sprintMultiplier ?? SPRINT_MULTIPLIER;
    this.lookSensitivity = options.lookSensitivity ?? LOOK_SENSITIVITY;
    this.bindEvents();
  }

  get speed(): number {
    return this.moveSpeed;
  }

  setActive(active: boolean, gameplayCamera?: THREE.PerspectiveCamera): void {
    if (this.active === active) return;
    this.active = active;
    this.keys.clear();
    this.dragging = false;
    if (active && gameplayCamera) {
      this.positionBehind(gameplayCamera);
    }
  }

  isActive(): boolean {
    return this.active;
  }

  /** Places the observer camera elevated and behind `gameplayCamera` looking straight at its frustum cone. */
  positionBehind(gameplayCamera: THREE.PerspectiveCamera): void {
    gameplayCamera.updateMatrixWorld();
    gameplayCamera.getWorldDirection(this.forward);
    this.backOffset.copy(this.forward).multiplyScalar(-85);
    this.camera.position.copy(gameplayCamera.position).add(this.backOffset);
    this.camera.position.y = Math.max(12, this.camera.position.y + 52);
    this.camera.aspect = gameplayCamera.aspect;
    this.camera.lookAt(
      gameplayCamera.position.x + this.forward.x * 55,
      gameplayCamera.position.y + this.forward.y * 55,
      gameplayCamera.position.z + this.forward.z * 55,
    );
    const euler = new THREE.Euler().setFromQuaternion(this.camera.quaternion, 'YXZ');
    this.yaw = euler.y;
    this.pitch = THREE.MathUtils.clamp(euler.x, -PITCH_LIMIT, PITCH_LIMIT);
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();
  }

  setAspect(aspect: number): void {
    this.camera.aspect = Math.max(0.1, aspect);
    this.camera.updateProjectionMatrix();
  }

  update(dt: number): void {
    if (!this.active) return;
    this.moveDir.set(0, 0, 0);

    const fwdInput =
      (this.isDown('KeyW', 'ArrowUp') ? 1 : 0) -
      (this.isDown('KeyS', 'ArrowDown') ? 1 : 0);
    const rightInput =
      (this.isDown('KeyD', 'ArrowRight') ? 1 : 0) -
      (this.isDown('KeyA', 'ArrowLeft') ? 1 : 0);
    const vertInput =
      (this.isDown('Space', 'KeyE') ? 1 : 0) -
      (this.isDown('KeyQ', 'ControlLeft', 'ControlRight') ? 1 : 0);

    if (fwdInput !== 0 || rightInput !== 0) {
      this.camera.getWorldDirection(this.forward);
      this.forward.y = 0;
      if (this.forward.lengthSq() > 1e-6) this.forward.normalize();
      this.right.crossVectors(this.forward, this.up).normalize();
      this.moveDir.addScaledVector(this.forward, fwdInput);
      this.moveDir.addScaledVector(this.right, rightInput);
    }
    this.moveDir.y += vertInput;

    if (this.moveDir.lengthSq() > 0) {
      this.moveDir.normalize();
      const speed = this.isDown('ShiftLeft', 'ShiftRight')
        ? this.moveSpeed * this.sprintMultiplier
        : this.moveSpeed;
      this.camera.position.addScaledVector(this.moveDir, speed * Math.max(0, dt));
      this.camera.updateMatrixWorld();
    }
  }

  dispose(): void {
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onBlur);
    window.removeEventListener('pointerup', this.onPointerUp);
    window.removeEventListener('pointermove', this.onPointerMove);
    this.domElement.removeEventListener('pointerdown', this.onPointerDown);
    this.domElement.removeEventListener('wheel', this.onWheel);
  }

  private bindEvents(): void {
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
    window.addEventListener('pointerup', this.onPointerUp);
    window.addEventListener('pointermove', this.onPointerMove);
    this.domElement.addEventListener('pointerdown', this.onPointerDown);
    this.domElement.addEventListener('wheel', this.onWheel, { passive: false });
  }

  private isDown(...codes: string[]): boolean {
    for (const code of codes) {
      if (this.keys.has(code)) return true;
    }
    return false;
  }

  private applyRotation(): void {
    this.camera.rotation.order = 'YXZ';
    this.camera.rotation.y = this.yaw;
    this.camera.rotation.x = this.pitch;
    this.camera.rotation.z = 0;
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (!this.active) return;
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement || event.target instanceof HTMLTextAreaElement) {
      return;
    }
    this.keys.add(event.code);
  };

  private readonly onKeyUp = (event: KeyboardEvent): void => {
    this.keys.delete(event.code);
  };

  private readonly onBlur = (): void => {
    this.keys.clear();
    this.dragging = false;
  };

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (!this.active) return;
    this.dragging = true;
    this.lastX = event.clientX;
    this.lastY = event.clientY;
  };

  private readonly onPointerUp = (): void => {
    this.dragging = false;
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (!this.active) return;
    if (document.pointerLockElement === this.domElement) {
      this.yaw -= event.movementX * this.lookSensitivity;
      this.pitch = THREE.MathUtils.clamp(this.pitch - event.movementY * this.lookSensitivity, -PITCH_LIMIT, PITCH_LIMIT);
      this.applyRotation();
      return;
    }
    if (!this.dragging) return;
    const dx = event.clientX - this.lastX;
    const dy = event.clientY - this.lastY;
    this.lastX = event.clientX;
    this.lastY = event.clientY;
    this.yaw -= dx * this.lookSensitivity;
    this.pitch = THREE.MathUtils.clamp(this.pitch - dy * this.lookSensitivity, -PITCH_LIMIT, PITCH_LIMIT);
    this.applyRotation();
  };

  private readonly onWheel = (event: WheelEvent): void => {
    if (!this.active) return;
    event.preventDefault();
    const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
    this.moveSpeed = THREE.MathUtils.clamp(this.moveSpeed * factor, MIN_SPEED, MAX_SPEED);
  };
}

/**
 * Lightweight wireframe + translucent visibility-cone gizmo anchored to `gameplayCamera`.
 * Budget when ON: exactly 2 draw calls (`LineSegments` + translucent `Mesh`) and 2 simple
 * materials (`LineBasicMaterial` + `MeshBasicMaterial`). Budget when OFF: 0 draw calls (`visible = false`).
 */
export class GameplayFrustumGizmo {
  readonly group = new THREE.Group();
  private readonly lineSegments: THREE.LineSegments;
  private readonly lineGeo: THREE.BufferGeometry;
  private readonly linePositions: Float32Array;
  private readonly lineMat: THREE.LineBasicMaterial;
  private readonly coneMesh: THREE.Mesh;
  private readonly coneGeo: THREE.BufferGeometry;
  private readonly conePositions: Float32Array;
  private readonly coneMat: THREE.MeshBasicMaterial;
  private lastFov = -1;
  private lastAspect = -1;
  private lastNear = -1;
  private lastFar = -1;
  private lastRingA = -1;
  private lastRingB = -1;

  // 12 frustum edges + 4×2 threshold ring edges (165m, 200m) + 1 forward axis arrow + 3 arrow head ticks + 12 body box edges = 36 segments (72 verts)
  private static readonly SEGMENT_COUNT = 36;
  // 4 side cone faces + 1 far cap = 5 quads = 10 tris = 30 vertices
  private static readonly CONE_VERT_COUNT = 30;

  constructor() {
    this.group.name = 'gameplay-frustum-gizmo';
    this.group.visible = false;
    this.group.frustumCulled = false;

    this.linePositions = new Float32Array(GameplayFrustumGizmo.SEGMENT_COUNT * 2 * 3);
    this.lineGeo = new THREE.BufferGeometry();
    this.lineGeo.setAttribute('position', new THREE.BufferAttribute(this.linePositions, 3));
    this.lineMat = new THREE.LineBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.95,
      depthTest: true,
      depthWrite: false,
    });
    this.lineSegments = new THREE.LineSegments(this.lineGeo, this.lineMat);
    this.lineSegments.name = 'gameplay-frustum-wire';
    this.lineSegments.castShadow = false;
    this.lineSegments.receiveShadow = false;
    this.lineSegments.frustumCulled = false;
    this.lineSegments.renderOrder = 1002;

    this.conePositions = new Float32Array(GameplayFrustumGizmo.CONE_VERT_COUNT * 3);
    this.coneGeo = new THREE.BufferGeometry();
    this.coneGeo.setAttribute('position', new THREE.BufferAttribute(this.conePositions, 3));
    this.coneMat = new THREE.MeshBasicMaterial({
      color: 0x0ea5e9,
      transparent: true,
      opacity: 0.09,
      side: THREE.DoubleSide,
      depthWrite: false,
      depthTest: true,
    });
    this.coneMesh = new THREE.Mesh(this.coneGeo, this.coneMat);
    this.coneMesh.name = 'gameplay-frustum-cone';
    this.coneMesh.castShadow = false;
    this.coneMesh.receiveShadow = false;
    this.coneMesh.frustumCulled = false;
    this.coneMesh.renderOrder = 1001;

    this.group.add(this.coneMesh, this.lineSegments);
  }

  setVisible(visible: boolean): void {
    this.group.visible = visible;
  }

  isVisible(): boolean {
    return this.group.visible;
  }

  /** Syncs position, orientation, and frustum geometry strictly from `gameplayCamera`. */
  update(gameplayCamera: THREE.PerspectiveCamera, lod0RadiusM = 200, detailFadeM = 165): void {
    if (!this.group.visible) return;
    gameplayCamera.updateMatrixWorld();
    this.group.position.copy(gameplayCamera.position);
    this.group.quaternion.copy(gameplayCamera.quaternion);

    const fov = gameplayCamera.fov;
    const aspect = gameplayCamera.aspect;
    const near = Math.max(0.1, gameplayCamera.near);
    const far = Math.max(lod0RadiusM, 200);
    const ringA = Math.min(far - 1, Math.max(near + 1, detailFadeM));
    const ringB = Math.min(far, Math.max(ringA + 1, lod0RadiusM));

    if (
      Math.abs(fov - this.lastFov) < 1e-4 &&
      Math.abs(aspect - this.lastAspect) < 1e-4 &&
      Math.abs(near - this.lastNear) < 1e-4 &&
      Math.abs(far - this.lastFar) < 1e-2 &&
      Math.abs(ringA - this.lastRingA) < 1e-2 &&
      Math.abs(ringB - this.lastRingB) < 1e-2
    ) {
      return;
    }

    this.lastFov = fov;
    this.lastAspect = aspect;
    this.lastNear = near;
    this.lastFar = far;
    this.lastRingA = ringA;
    this.lastRingB = ringB;

    const tanHalfFov = Math.tan(THREE.MathUtils.degToRad(fov * 0.5));
    const cornersAt = (dist: number): [number, number, number][] => {
      const hh = dist * tanHalfFov;
      const hw = hh * aspect;
      const z = -dist;
      return [
        [-hw, hh, z],
        [hw, hh, z],
        [hw, -hh, z],
        [-hw, -hh, z],
      ];
    };

    const nC = cornersAt(near);
    const fC = cornersAt(far);
    const aC = cornersAt(ringA);
    const bC = cornersAt(ringB);

    let li = 0;
    const seg = (a: [number, number, number], b: [number, number, number]) => {
      this.linePositions[li++] = a[0];
      this.linePositions[li++] = a[1];
      this.linePositions[li++] = a[2];
      this.linePositions[li++] = b[0];
      this.linePositions[li++] = b[1];
      this.linePositions[li++] = b[2];
    };

    // Near & far rectangles + 4 side rays
    for (let i = 0; i < 4; i++) {
      const next = (i + 1) & 3;
      seg(nC[i], nC[next]);
      seg(fC[i], fC[next]);
      seg(nC[i], fC[i]);
    }
    // Threshold rings (detail fade e.g. 165m and LOD0 radius e.g. 200m)
    for (let i = 0; i < 4; i++) {
      const next = (i + 1) & 3;
      seg(aC[i], aC[next]);
      seg(bC[i], bC[next]);
    }
    // Forward axis arrow + head
    const arrowLen = Math.min(far * 0.35, 42);
    seg([0, 0, 0], [0, 0, -arrowLen]);
    seg([0, 0, -arrowLen], [-3.2, 0, -arrowLen + 6]);
    seg([0, 0, -arrowLen], [3.2, 0, -arrowLen + 6]);
    seg([0, 0, -arrowLen], [0, 3.2, -arrowLen + 6]);

    // Camera body marker box (2.4 × 1.6 × 3.2m centered at origin)
    const bx = 1.2, by = 0.8, bz = 1.6;
    const box: [number, number, number][] = [
      [-bx, by, -bz], [bx, by, -bz], [bx, -by, -bz], [-bx, -by, -bz],
      [-bx, by, bz], [bx, by, bz], [bx, -by, bz], [-bx, -by, bz],
    ];
    for (let i = 0; i < 4; i++) {
      const next = (i + 1) & 3;
      seg(box[i], box[next]);
      seg(box[i + 4], box[next + 4]);
      seg(box[i], box[i + 4]);
    }
    (this.lineGeo.attributes.position as THREE.BufferAttribute).needsUpdate = true;

    // Translucent frustum faces
    let ci = 0;
    const tri = (
      a: [number, number, number],
      b: [number, number, number],
      c: [number, number, number],
    ) => {
      this.conePositions[ci++] = a[0];
      this.conePositions[ci++] = a[1];
      this.conePositions[ci++] = a[2];
      this.conePositions[ci++] = b[0];
      this.conePositions[ci++] = b[1];
      this.conePositions[ci++] = b[2];
      this.conePositions[ci++] = c[0];
      this.conePositions[ci++] = c[1];
      this.conePositions[ci++] = c[2];
    };
    const quad = (
      a: [number, number, number],
      b: [number, number, number],
      c: [number, number, number],
      d: [number, number, number],
    ) => {
      tri(a, b, c);
      tri(a, c, d);
    };
    for (let i = 0; i < 4; i++) {
      const next = (i + 1) & 3;
      quad(nC[i], nC[next], fC[next], fC[i]);
    }
    quad(fC[0], fC[1], fC[2], fC[3]);
    (this.coneGeo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    this.coneGeo.computeBoundingSphere();
  }

  dispose(): void {
    this.lineGeo.dispose();
    this.lineMat.dispose();
    this.coneGeo.dispose();
    this.coneMat.dispose();
  }
}
