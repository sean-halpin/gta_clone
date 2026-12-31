import * as THREE from 'three';

export interface FlyCameraOptions {
  moveSpeed?: number;
  sprintMultiplier?: number;
  lookSensitivity?: number;
  /** Exponential acceleration responsiveness (1/s). Higher = snappier ramp-up. */
  acceleration?: number;
  /** Exponential deceleration responsiveness (1/s). Higher = quicker stop. */
  deceleration?: number;
}

const DEFAULT_MOVE_SPEED = 45;
const DEFAULT_SPRINT_MULTIPLIER = 2.5;
const DEFAULT_LOOK_SENSITIVITY = 0.0024;
const DEFAULT_ACCELERATION = 10.0;
const DEFAULT_DECELERATION = 8.5;
const PITCH_LIMIT = Math.PI / 2 - 0.02;

/**
 * Simple collision-free free-fly camera:
 * - WASD / Arrow keys: horizontal flight
 * - Space / E: fly up, Q: fly down
 * - Shift: faster movement
 * - Mouse look gains focus automatically (turns without clicking).
 * - Esc releases mouse focus; clicking the main view regains focus.
 */
export class FlyCameraController {
  private readonly camera: THREE.PerspectiveCamera;
  private readonly domElement: HTMLElement;
  private readonly moveSpeed: number;
  private readonly sprintMultiplier: number;
  private readonly lookSensitivity: number;
  private readonly acceleration: number;
  private readonly deceleration: number;

  private readonly keys = new Set<string>();
  private readonly forward = new THREE.Vector3();
  private readonly right = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly moveDir = new THREE.Vector3();
  private readonly velocity = new THREE.Vector3();
  private readonly targetVelocity = new THREE.Vector3();

  private yaw = 0.35;
  private pitch = -0.18;
  private inputEnabled = true;
  private hasFocus = true;
  private hasLastPointer = false;
  private lastPointerX = 0;
  private lastPointerY = 0;

  constructor(
    camera: THREE.PerspectiveCamera,
    domElement: HTMLElement,
    options: FlyCameraOptions = {},
  ) {
    this.camera = camera;
    this.domElement = domElement;
    this.moveSpeed = options.moveSpeed ?? DEFAULT_MOVE_SPEED;
    this.sprintMultiplier = options.sprintMultiplier ?? DEFAULT_SPRINT_MULTIPLIER;
    this.lookSensitivity = options.lookSensitivity ?? DEFAULT_LOOK_SENSITIVITY;
    this.acceleration = options.acceleration ?? DEFAULT_ACCELERATION;
    this.deceleration = options.deceleration ?? DEFAULT_DECELERATION;

    this.camera.rotation.order = 'YXZ';
    this.syncFromCamera(true);
    this.bindEvents();
    this.tryRequestPointerLock();
  }

  /** Syncs internal yaw/pitch from camera quaternion (never leaves roll or stale angles). */
  syncFromCamera(keepDefaultIfIdentity = false): void {
    const q = this.camera.quaternion;
    const isIdentity =
      Math.abs(q.x) < 1e-5 &&
      Math.abs(q.y) < 1e-5 &&
      Math.abs(q.z) < 1e-5 &&
      Math.abs(q.w - 1) < 1e-5;
    if (!keepDefaultIfIdentity || !isIdentity) {
      const euler = new THREE.Euler().setFromQuaternion(q, 'YXZ');
      this.yaw = euler.y;
      this.pitch = THREE.MathUtils.clamp(euler.x, -PITCH_LIMIT, PITCH_LIMIT);
    }
    this.camera.rotation.order = 'YXZ';
    this.applyRotation();
  }

  isFocused(): boolean {
    return this.hasFocus || document.pointerLockElement === this.domElement;
  }

  /** Suspends fly-cam input/pointer-lock while Drive Mode owns mouse drag/look. */
  setInputEnabled(enabled: boolean): void {
    if (this.inputEnabled === enabled) return;
    this.inputEnabled = enabled;
    if (!enabled) {
      this.keys.clear();
      this.hasLastPointer = false;
      this.velocity.set(0, 0, 0);
      if (document.pointerLockElement === this.domElement && document.exitPointerLock) {
        document.exitPointerLock();
      }
    }
  }

  update(dt: number): void {
    this.moveDir.set(0, 0, 0);

    const forwardInput =
      (this.isDown('KeyW', 'ArrowUp') ? 1 : 0) -
      (this.isDown('KeyS', 'ArrowDown') ? 1 : 0);
    const rightInput =
      (this.isDown('KeyD', 'ArrowRight') ? 1 : 0) -
      (this.isDown('KeyA', 'ArrowLeft') ? 1 : 0);
    const verticalInput =
      (this.isDown('Space', 'KeyE') ? 1 : 0) -
      (this.isDown('KeyQ') ? 1 : 0);

    if (forwardInput !== 0 || rightInput !== 0) {
      this.camera.getWorldDirection(this.forward);
      this.forward.y = 0;
      if (this.forward.lengthSq() > 0) {
        this.forward.normalize();
      }
      this.right.crossVectors(this.forward, this.up).normalize();

      this.moveDir.addScaledVector(this.forward, forwardInput);
      this.moveDir.addScaledVector(this.right, rightInput);
    }

    this.moveDir.y += verticalInput;

    const hasInput = this.moveDir.lengthSq() > 0;
    if (hasInput) {
      this.moveDir.normalize();
      const speed = this.isDown('ShiftLeft', 'ShiftRight')
        ? this.moveSpeed * this.sprintMultiplier
        : this.moveSpeed;
      this.targetVelocity.copy(this.moveDir).multiplyScalar(speed);
    } else {
      this.targetVelocity.set(0, 0, 0);
    }

    // Frame-rate independent smooth exponential acceleration & deceleration curve.
    const rate = hasInput ? this.acceleration : this.deceleration;
    const blend = 1 - Math.exp(-rate * Math.max(0, dt));
    this.velocity.lerp(this.targetVelocity, blend);
    if (!hasInput && this.velocity.lengthSq() < 1e-3) {
      this.velocity.set(0, 0, 0);
    }
    if (this.velocity.lengthSq() > 0) {
      this.camera.position.addScaledVector(this.velocity, dt);
    }
  }

  /** Copies the current world-space flight velocity into caller-owned scratch storage. */
  getVelocity(target: THREE.Vector3): THREE.Vector3 {
    return target.copy(this.velocity);
  }

  dispose(): void {
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onBlur);
    window.removeEventListener('pointermove', this.onPointerMove);
    document.removeEventListener('pointerlockchange', this.onPointerLockChange);
    this.domElement.removeEventListener('click', this.onCanvasClick);
    this.domElement.removeEventListener('pointerenter', this.onPointerEnter);
    this.domElement.removeEventListener('pointerleave', this.onPointerLeave);
  }

  private bindEvents(): void {
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
    window.addEventListener('pointermove', this.onPointerMove);
    document.addEventListener('pointerlockchange', this.onPointerLockChange);
    this.domElement.addEventListener('click', this.onCanvasClick);
    this.domElement.addEventListener('pointerenter', this.onPointerEnter);
    this.domElement.addEventListener('pointerleave', this.onPointerLeave);
  }

  private tryRequestPointerLock(): void {
    if (document.pointerLockElement === this.domElement) return;
    if (typeof this.domElement.requestPointerLock === 'function') {
      try {
        const result = this.domElement.requestPointerLock() as unknown as Promise<void> | undefined;
        if (result && typeof result.catch === 'function') {
          result.catch(() => {
            // Browsers may block pointer lock before a user gesture; hover look still works.
          });
        }
      } catch {
        // Ignore SecurityError when not inside a user gesture.
      }
    }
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

  private rotateBy(dx: number, dy: number): void {
    this.yaw -= dx * this.lookSensitivity;
    this.pitch = THREE.MathUtils.clamp(
      this.pitch - dy * this.lookSensitivity,
      -PITCH_LIMIT,
      PITCH_LIMIT,
    );
    this.applyRotation();
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (!this.inputEnabled) return;
    if (event.code === 'Escape') {
      this.hasFocus = false;
      this.hasLastPointer = false;
      if (document.pointerLockElement === this.domElement && document.exitPointerLock) {
        document.exitPointerLock();
      }
      return;
    }
    this.keys.add(event.code);
  };

  private readonly onKeyUp = (event: KeyboardEvent): void => {
    this.keys.delete(event.code);
  };

  private readonly onBlur = (): void => {
    this.keys.clear();
    this.velocity.set(0, 0, 0);
    this.hasLastPointer = false;
  };

  private readonly onCanvasClick = (): void => {
    if (!this.inputEnabled) return;
    this.hasFocus = true;
    this.hasLastPointer = false;
    this.tryRequestPointerLock();
  };

  private readonly onPointerEnter = (): void => {
    this.hasLastPointer = false;
  };

  private readonly onPointerLeave = (): void => {
    this.hasLastPointer = false;
  };

  private readonly onPointerLockChange = (): void => {
    if (document.pointerLockElement === this.domElement) {
      this.hasFocus = true;
    } else {
      // Esc exits pointer lock; drop hover look too until the user clicks again.
      this.hasFocus = false;
      this.hasLastPointer = false;
    }
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (!this.inputEnabled) return;
    if (document.pointerLockElement === this.domElement) {
      this.rotateBy(event.movementX, event.movementY);
      return;
    }

    if (!this.hasFocus) {
      return;
    }

    if (!this.hasLastPointer) {
      this.lastPointerX = event.clientX;
      this.lastPointerY = event.clientY;
      this.hasLastPointer = true;
      return;
    }

    const dx = event.clientX - this.lastPointerX;
    const dy = event.clientY - this.lastPointerY;
    this.lastPointerX = event.clientX;
    this.lastPointerY = event.clientY;
    this.rotateBy(dx, dy);
  };
}
