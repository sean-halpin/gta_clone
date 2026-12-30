/**
 * GTA V-style gamepad driving input manager tuned for macOS USB
 * Nintendo Switch Pro Controller (057E:2009) alongside analog Xbox/DualSense pads.
 *
 * Positional W3C `standard` mapping for Nintendo Switch Pro:
 *   B0=B, B1=A, B2=Y, B3=X, B4=L, B5=R, B6=ZL, B7=ZR,
 *   B8=- (Minus), B9=+ (Plus), B10=L3, B11=R3,
 *   B12=D-Up, B13=D-Down, B14=D-Left, B15=D-Right
 */

export interface GamepadDriveState {
  connected: boolean;
  name: string;
  mapping: string;
  isSwitchPro: boolean;
  isRawHidWarning: boolean;
  activeInput: 'gamepad' | 'keyboard';
  throttle: number;
  brake: number;
  steer: number;
  handbrake: number;
  camOrbitX: number;
  camOrbitY: number;
  /** Raw D-pad axes for debug node editing: right = +1, up = +1. */
  dpadX: number;
  dpadY: number;
  lookBack: boolean;
  horn: boolean;
  cycleCameraPressed: boolean;
  cycleStabilityPressed: boolean;
  toggleHeadlightsPressed: boolean;
  resetPressed: boolean;
}

export interface GamepadTuning {
  digitalTriggerRampMs: number;
  stickDeadzone: number;
  invertCameraY: boolean;
}

/** Detects Nintendo Switch Pro Controller (USB 057E:2009 or name match). */
export function isSwitchProController(id: string): boolean {
  const lower = id.toLowerCase();
  return (
    lower.includes('057e') && lower.includes('2009') ||
    lower.includes('pro controller') ||
    lower.includes('nintendo')
  );
}

/** Applies a radial deadzone + smooth precision curve to a 2D stick pair. */
export function applyRadialDeadzone(
  x: number,
  y: number,
  deadzone: number,
  out: { x: number; y: number },
  curvePower = 1.45,
): void {
  const mag = Math.hypot(x, y);
  if (mag <= deadzone || deadzone >= 0.99) {
    out.x = 0;
    out.y = 0;
    return;
  }
  const scaled = Math.min(1, (mag - deadzone) / (1 - deadzone));
  const curved = Math.pow(scaled, curvePower);
  const ratio = curved / mag;
  out.x = x * ratio;
  out.y = y * ratio;
}

/**
 * Asymmetric progressive ramp for digital triggers (e.g. Switch Pro ZL/ZR):
 * smooth ease-in over `rampMs` (~220ms) for tap-feathering, fast ~60ms release.
 */
export function stepDigitalTrigger(current: number, pressed: boolean, dt: number, rampMs: number): number {
  if (pressed) {
    const upSec = Math.max(0.04, rampMs / 1000);
    return Math.min(1, current + dt / upSec);
  }
  const downSec = 0.06;
  return Math.max(0, current - dt / downSec);
}

export class GamepadDriveInput {
  readonly state: GamepadDriveState = {
    connected: false,
    name: 'None',
    mapping: '',
    isSwitchPro: false,
    isRawHidWarning: false,
    activeInput: 'keyboard',
    throttle: 0,
    brake: 0,
    steer: 0,
    handbrake: 0,
    camOrbitX: 0,
    camOrbitY: 0,
    dpadX: 0,
    dpadY: 0,
    lookBack: false,
    horn: false,
    cycleCameraPressed: false,
    cycleStabilityPressed: false,
    toggleHeadlightsPressed: false,
    resetPressed: false,
  };

  private digitalThrottle = 0;
  private digitalBrake = 0;
  private prevMinus = false;
  private prevDpadUp = false;
  private prevDpadRight = false;
  private prevPlus = false;
  private xHoldTimer = 0;
  private xResetFired = false;
  private sawAnalogZr = false;
  private sawAnalogZl = false;
  private readonly stickTmp = { x: 0, y: 0 };

  poll(dt: number, tuning: GamepadTuning, keyboardActive: boolean): GamepadDriveState {
    const s = this.state;
    s.cycleCameraPressed = false;
    s.cycleStabilityPressed = false;
    s.toggleHeadlightsPressed = false;
    s.resetPressed = false;

    const pads = typeof navigator !== 'undefined' && navigator.getGamepads ? navigator.getGamepads() : [];
    const pad = pads.find((p) => p && p.connected);
    if (!pad) {
      s.connected = false;
      s.name = 'None';
      s.mapping = '';
      s.isSwitchPro = false;
      s.isRawHidWarning = false;
      s.activeInput = 'keyboard';
      s.throttle = 0;
      s.brake = 0;
      s.steer = 0;
      s.handbrake = 0;
      s.camOrbitX = 0;
      s.camOrbitY = 0;
      s.dpadX = 0;
      s.dpadY = 0;
      s.lookBack = false;
      s.horn = false;
      this.digitalThrottle = 0;
      this.digitalBrake = 0;
      return s;
    }

    s.connected = true;
    s.name = pad.id || 'Gamepad';
    s.mapping = pad.mapping || '';
    s.isSwitchPro = isSwitchProController(s.name);
    s.isRawHidWarning = pad.mapping === '';

    const btn = (i: number) => pad.buttons[i];
    const pressed = (i: number) => Boolean(btn(i)?.pressed);
    const val = (i: number) => btn(i)?.value ?? 0;

    // Detect if triggers report fractional analog values (Xbox/DualSense) vs binary 0/1 (Switch Pro).
    const zrVal = val(7);
    const zlVal = val(6);
    if (zrVal > 0.02 && zrVal < 0.98) this.sawAnalogZr = true;
    if (zlVal > 0.02 && zlVal < 0.98) this.sawAnalogZl = true;
    const isDigitalZr = s.isSwitchPro || !this.sawAnalogZr;
    const isDigitalZl = s.isSwitchPro || !this.sawAnalogZl;

    const zrPressed = pressed(7) || zrVal > 0.5;
    const zlPressed = pressed(6) || zlVal > 0.5;

    let throttle = isDigitalZr
      ? (this.digitalThrottle = stepDigitalTrigger(this.digitalThrottle, zrPressed, dt, tuning.digitalTriggerRampMs))
      : zrVal;
    const brake = isDigitalZl
      ? (this.digitalBrake = stepDigitalTrigger(this.digitalBrake, zlPressed, dt, tuning.digitalTriggerRampMs))
      : zlVal;

    // Optional L bumper (B4) modifier: 50% throttle cruise/control assist.
    if (pressed(4)) throttle *= 0.5;

    // Keep steering raw so the shared fixed-step rack owns deadzone, gamma and filtering.
    const steer = Math.max(-1, Math.min(1, pad.axes[0] ?? 0));

    // Right stick free 360° camera orbit + clamped pitch.
    applyRadialDeadzone(pad.axes[2] ?? 0, pad.axes[3] ?? 0, tuning.stickDeadzone, this.stickTmp, 1.35);
    const camOrbitX = this.stickTmp.x;
    const camOrbitY = tuning.invertCameraY ? -this.stickTmp.y : this.stickTmp.y;

    // GTA V positional bindings.
    const handbrake = pressed(5) || pressed(0) ? 1 : 0; // R (B5) or B (B0)
    const lookBack = pressed(11); // R3 (hold)
    const horn = pressed(10);     // L3 (hold)

    const minus = pressed(8);
    if (minus && !this.prevMinus) s.cycleCameraPressed = true;
    this.prevMinus = minus;

    const dpadUp = pressed(12);
    const dpadDown = pressed(13);
    const dpadLeft = pressed(14);
    const dpadRight = pressed(15);
    s.dpadX = (dpadRight ? 1 : 0) - (dpadLeft ? 1 : 0);
    s.dpadY = (dpadUp ? 1 : 0) - (dpadDown ? 1 : 0);
    if (dpadUp && !this.prevDpadUp) s.cycleStabilityPressed = true;
    this.prevDpadUp = dpadUp;

    if (dpadRight && !this.prevDpadRight) s.toggleHeadlightsPressed = true;
    this.prevDpadRight = dpadRight;

    const plus = pressed(9);
    if (plus && !this.prevPlus) s.resetPressed = true;
    this.prevPlus = plus;

    // Hold X (B3) ~0.45s to reset/upright car.
    if (pressed(3)) {
      this.xHoldTimer += dt;
      if (this.xHoldTimer >= 0.45 && !this.xResetFired) {
        s.resetPressed = true;
        this.xResetFired = true;
      }
    } else {
      this.xHoldTimer = 0;
      this.xResetFired = false;
    }

    const padUsed =
      zrPressed || zlPressed || Math.abs(steer) > 0.01 || Math.abs(camOrbitX) > 0.01 ||
      Math.abs(camOrbitY) > 0.01 || s.dpadX !== 0 || s.dpadY !== 0 || handbrake > 0 || lookBack || horn ||
      s.cycleCameraPressed || s.cycleStabilityPressed || s.toggleHeadlightsPressed || s.resetPressed;

    if (padUsed) s.activeInput = 'gamepad';
    else if (keyboardActive) s.activeInput = 'keyboard';

    s.throttle = throttle;
    s.brake = brake;
    s.steer = steer;
    s.handbrake = handbrake;
    s.camOrbitX = camOrbitX;
    s.camOrbitY = camOrbitY;
    s.lookBack = lookBack;
    s.horn = horn;
    return s;
  }
}
