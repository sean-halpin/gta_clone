import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SIMULATION_BUBBLE_CONFIG,
  SimulationBubbleManager,
  classifySimulationTierWithHysteresis,
  computeSimulationDetailWeight,
} from '../src/simulation/simulationBubble';

describe('SimulationBubble', () => {
  it('classifies tiers accurately with symmetric hysteresis preventing oscillation', () => {
    const cfg = {
      ...DEFAULT_SIMULATION_BUBBLE_CONFIG,
      nearRadiusM: 30,
      midRadiusM: 100,
      farRadiusM: 300,
      hysteresisM: 5,
    };

    // Moving outward across Near -> Mid requires > 35m.
    expect(classifySimulationTierWithHysteresis(34, 'near', cfg)).toBe('near');
    expect(classifySimulationTierWithHysteresis(36, 'near', cfg)).toBe('mid');

    // Moving inward across Mid -> Near requires <= 25m.
    expect(classifySimulationTierWithHysteresis(26, 'mid', cfg)).toBe('mid');
    expect(classifySimulationTierWithHysteresis(24, 'mid', cfg)).toBe('near');

    // Moving outward across Mid -> Far requires > 105m.
    expect(classifySimulationTierWithHysteresis(104, 'mid', cfg)).toBe('mid');
    expect(classifySimulationTierWithHysteresis(106, 'mid', cfg)).toBe('far');

    // Moving inward across Far -> Mid requires <= 95m.
    expect(classifySimulationTierWithHysteresis(96, 'far', cfg)).toBe('far');
    expect(classifySimulationTierWithHysteresis(94, 'far', cfg)).toBe('mid');

    // Moving outward across Far -> Dormant requires > 305m.
    expect(classifySimulationTierWithHysteresis(304, 'far', cfg)).toBe('far');
    expect(classifySimulationTierWithHysteresis(306, 'far', cfg)).toBe('dormant');

    // Moving inward across Dormant -> Far requires <= 295m.
    expect(classifySimulationTierWithHysteresis(296, 'dormant', cfg)).toBe('dormant');
    expect(classifySimulationTierWithHysteresis(294, 'dormant', cfg)).toBe('far');
  });

  it('computes smooth detail weights clamped to [0, 1]', () => {
    const cfg = DEFAULT_SIMULATION_BUBBLE_CONFIG;
    expect(computeSimulationDetailWeight(0, cfg)).toBe(1);
    expect(computeSimulationDetailWeight(cfg.nearRadiusM, cfg)).toBe(1);
    const mid = computeSimulationDetailWeight((cfg.nearRadiusM + cfg.farRadiusM) * 0.5, cfg);
    expect(mid).toBeCloseTo(0.5, 5);
    expect(computeSimulationDetailWeight(cfg.farRadiusM, cfg)).toBe(0);
    expect(computeSimulationDetailWeight(cfg.farRadiusM + 100, cfg)).toBe(0);
  });

  it('schedules Near every frame, reduces Mid/Far frequency, and skips Dormant entities', () => {
    let nearTicks = 0;
    let midTicks = 0;
    let farTicks = 0;
    let dormantTicks = 0;
    const transitions: string[] = [];

    const mgr = new SimulationBubbleManager(
      {
        nearRadiusM: 30,
        midRadiusM: 100,
        farRadiusM: 300,
        hysteresisM: 5,
        nearIntervalSec: 0,
        midIntervalSec: 0.05,
        farIntervalSec: 0.25,
      },
      {
        onTierChange: (e, prev, next) => transitions.push(`${e.id}:${prev}->${next}`),
        onUpdate: (e) => {
          if (e.tier === 'near') nearTicks += 1;
          else if (e.tier === 'mid') midTicks += 1;
          else if (e.tier === 'far') farTicks += 1;
          else dormantTicks += 1;
        },
      },
    );

    mgr.register('a', 10, 0, 0);   // near
    mgr.register('b', 60, 0, 0);   // mid
    mgr.register('c', 180, 0, 0);  // far
    mgr.register('d', 400, 0, 0);  // dormant

    // Simulate 1 second at 60 FPS (60 steps of 1/60 s).
    for (let i = 0; i < 60; i++) {
      mgr.update(0, 0, 0, 1 / 60);
    }

    const counts = mgr.getCounts();
    expect(counts.total).toBe(4);
    expect(counts.near).toBe(1);
    expect(counts.mid).toBe(1);
    expect(counts.far).toBe(1);
    expect(counts.dormant).toBe(1);

    expect(nearTicks).toBe(60);
    expect(midTicks).toBeGreaterThanOrEqual(15);
    expect(midTicks).toBeLessThanOrEqual(22);
    expect(farTicks).toBeGreaterThanOrEqual(3);
    expect(farTicks).toBeLessThanOrEqual(5);
    expect(dormantTicks).toBe(0);
    expect(transitions).toContain('a:dormant->near');
    expect(transitions).toContain('b:dormant->mid');
    expect(transitions).toContain('c:dormant->far');
  });

  it('invokes deactivate callback on unregister and clear without dangling references', () => {
    const deactivated: string[] = [];
    const mgr = new SimulationBubbleManager({}, {
      onDeactivate: (e) => deactivated.push(e.id),
    });
    mgr.register('x', 5, 0, 0);
    mgr.register('y', 10, 0, 0);
    mgr.update(0, 0, 0, 0.016);

    expect(mgr.unregister('x')).toBe(true);
    expect(mgr.unregister('x')).toBe(false);
    expect(mgr.size()).toBe(1);
    expect(deactivated).toEqual(['x']);

    mgr.clear();
    expect(mgr.size()).toBe(0);
    expect(deactivated).toEqual(['x', 'y']);
  });
});
