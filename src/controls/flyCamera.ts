import * as THREE from 'three';

export interface FlyCameraOptions {
  moveSpeed?: number;
  sprintMultiplier?: number;
  lookSensitivity?: number;
}

const DEFAULT_MOVE_SPEED = 45;
const DEFAULT_SPRINT_MULTIPLIER = 2.5;
const DEFAULT_LOOK_SENSITIVITY = 0.0024;
const PITCH_LIMIT = Math.PI / 2 - 0.02;

/**
 * Simple collision-free free-fly camera supporting:
 * - WASD / Arrow keys: horizontal flight
 * - Space / E: fly up, C / Q: fly down
 * - Shift: faster movement
 * - Mouse look via pointer lock (click) or click-and-drag fallback
 */
export class FlyCameraController {
  private readonly camera: THREE.PerspectiveCamera;
  private readonly domElement: HTMLElement;
  private readonly moveSpeed: number;
  private readonly sprintMultiplier: number;
  private readonly lookSensitivity: number;

  private readonly keys = new Set<string>();
  private readonly forward = new THREE.Vector3();
  private readonly right = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly moveDir = new THREE.Vector3();

  private yaw = 0;
  private pitch = -0.25;
  private isDragging = false;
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

    this.camera.rotation.order = 'YXZ';
    this.applyRotation();
    this.bindEvents();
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
      (this.isDown('KeyC', 'KeyQ') ? 1 : 0);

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

    if (this.moveDir.lengthSq() > 0) {
      this.moveDir.normalize();
      const speed = this.isDown('ShiftLeft', 'ShiftRight')
        ? this.moveSpeed * this.sprintMultiplier
        : this.moveSpeed;
      this.camera.position.addScaledVector(this.moveDir, speed * dt);
    }
  }

  dispose(): void {
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onBlur);
    window.removeEventListener('pointerup', this.onPointerUp);
    window.removeEventListener('pointermove', this.onPointerMove);
    this.domElement.removeEventListener('pointerdown', this.onPointerDown);
    this.domElement.removeEventListener('dblclick', this.onDoubleClick);
  }

  private bindEvents(): void {
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
    window.addEventListener('pointerup', this.onPointerUp);
    window.addEventListener('pointermove', this.onPointerMove);
    this.domElement.addEventListener('pointerdown', this.onPointerDown);
    this.domElement.addEventListener('dblclick', this.onDoubleClick);
  }

  private isDown(...codes: string[]): boolean {
    for (const code of codes) {
      if (this.keys.has(code)) return true;
    }
    return false;
  }

  private applyRotation(): void {
    this.camera.rotation.y = this.yaw;
    this.camera.rotation.x = this.pitch;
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
    this.keys.add(event.code);
  };

  private readonly onKeyUp = (event: KeyboardEvent): void => {
    this.keys.delete(event.code);
  };

  private readonly onBlur = (): void => {
    this.keys.clear();
    this.isDragging = false;
  };

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (document.pointerLockElement !== this.domElement) {
      this.isDragging = true;
      this.lastPointerX = event.clientX;
      this.lastPointerY = event.clientY;
    }
  };

  private readonly onDoubleClick = (): void => {
    if (document.pointerLockElement !== this.domElement && this.domElement.requestPointerLock) {
      this.domElement.requestPointerLock();
    }
  };

  private readonly onPointerUp = (): void => {
    this.isDragging = false;
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (document.pointerLockElement === this.domElement) {
      this.rotateBy(event.movementX, event.movementY);
    } else if (this.isDragging) {
      const dx = event.clientX - this.lastPointerX;
      const dy = event.clientY - this.lastPointerY;
      this.lastPointerX = event.clientX;
      this.lastPointerY = event.clientY;
      this.rotateBy(dx, dy);
    }
  };
}
