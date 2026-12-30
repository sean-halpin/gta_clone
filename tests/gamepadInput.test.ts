import { describe, expect, it } from 'vitest';
import {
  GamepadDriveInput,
  applyRadialDeadzone,
  isSwitchProController,
  stepDigitalTrigger,
} from '../src/physics/gamepadInput';
import { ENGINE_WORKLET_CODE, ENGINE_WORKLET_NAME } from '../src/audio/engineWorklet';

describe('gamepadInput (Switch Pro 057E:2009 & GTA V controls)', () => {
  it('detects Nintendo Switch Pro Controller IDs cleanly', () => {
    expect(isSwitchProController('Pro Controller (Vendor: 057e Product: 2009)')).toBe(true);
    expect(isSwitchProController('Nintendo Switch Pro Controller')).toBe(true);
    expect(isSwitchProController('Xbox Wireless Controller (STANDARD GAMEPAD)')).toBe(false);
  });

  it('applies radial deadzone and smooth precision curve', () => {
    const out = { x: 0, y: 0 };
    applyRadialDeadzone(0.05, 0.05, 0.09, out);
    expect(out.x).toBe(0);
    expect(out.y).toBe(0);

    applyRadialDeadzone(1, 0, 0.09, out);
    expect(out.x).toBeCloseTo(1, 5);
    expect(out.y).toBeCloseTo(0, 5);

    applyRadialDeadzone(0.5, 0, 0.09, out);
    expect(out.x).toBeGreaterThan(0);
    expect(out.x).toBeLessThan(0.5);
  });

  it('applies asymmetric digital trigger ramp (slow ease-in, fast release)', () => {
    const after50ms = stepDigitalTrigger(0, true, 0.05, 220);
    expect(after50ms).toBeGreaterThan(0.15);
    expect(after50ms).toBeLessThan(0.35);

    const full = stepDigitalTrigger(0.8, true, 0.1, 220);
    expect(full).toBe(1);

    const released = stepDigitalTrigger(1.0, false, 0.04, 220);
    expect(released).toBeLessThan(0.4);

    const zeroed = stepDigitalTrigger(released, false, 0.05, 220);
    expect(zeroed).toBe(0);
  });

  it('exposes raw D-pad axes for crash-cage node editing while keeping edge triggers', () => {
    const fake = {
      id: 'Pro Controller (Vendor: 057e Product: 2009)',
      connected: true,
      mapping: 'standard',
      axes: [0, 0, 0, 0],
      buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })),
    };
    const original = navigator.getGamepads;
    (navigator as unknown as { getGamepads: () => Array<typeof fake> }).getGamepads = () => [fake];
    try {
      const pad = new GamepadDriveInput();
      const tuning = { digitalTriggerRampMs: 220, stickDeadzone: 0.09, invertCameraY: false };
      fake.buttons[15] = { pressed: true, value: 1 }; // D-pad right
      const right = pad.poll(1 / 60, tuning, false);
      expect(right.dpadX).toBe(1);
      expect(right.dpadY).toBe(0);
      expect(right.toggleHeadlightsPressed).toBe(true);

      fake.buttons[15] = { pressed: false, value: 0 };
      fake.buttons[14] = { pressed: true, value: 1 }; // D-pad left
      fake.buttons[12] = { pressed: true, value: 1 }; // D-pad up
      const leftUp = pad.poll(1 / 60, tuning, false);
      expect(leftUp.dpadX).toBe(-1);
      expect(leftUp.dpadY).toBe(1);
      expect(leftUp.cycleStabilityPressed).toBe(true);

      fake.buttons[14] = { pressed: false, value: 0 };
      fake.buttons[12] = { pressed: false, value: 0 };
      fake.buttons[13] = { pressed: true, value: 1 }; // D-pad down
      const down = pad.poll(1 / 60, tuning, false);
      expect(down.dpadX).toBe(0);
      expect(down.dpadY).toBe(-1);
    } finally {
      (navigator as unknown as { getGamepads: typeof original }).getGamepads = original;
    }
  });

  it('ships valid self-contained AudioWorklet source', () => {
    expect(ENGINE_WORKLET_CODE).toContain(`registerProcessor('${ENGINE_WORKLET_NAME}'`);
    expect(ENGINE_WORKLET_CODE).toContain('parameterDescriptors');
    expect(ENGINE_WORKLET_CODE).toContain('Math.tanh');
    // Check syntax cleanly with Function constructor (parse-only, never executes)
    expect(() => new Function(ENGINE_WORKLET_CODE)).not.toThrow();
  });
});
