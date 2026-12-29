import { describe, it, expect } from 'vitest';
import { JoltPhysicsWorld, type ImpactEvent } from '../src/physics/joltWorld';
import { DEFAULT_CITY_CONFIG } from '../src/world/config';
import { CITY_CONFIG, resetCityConfig } from '../src/config/cityConfig';

describe('Live JoltPhysicsWorld contact extraction', () => {
  it('fires omni-directional soft-body ImpactEvent when slamming a building wall (no wrapPointer aliasing)', async () => {
    resetCityConfig();
    CITY_CONFIG.softBody.enabled = true;
    const world = await JoltPhysicsWorld.create(DEFAULT_CITY_CONFIG);
    try {
      const worldAny = world as unknown as {
        bodyInterface: { SetLinearVelocity: (id: unknown, v: unknown) => void };
        carBodyId: unknown;
        Jolt: { Vec3: new (x: number, y: number, z: number) => unknown };
      };
      // Launch car sideways at +25 m/s (90 km/h) into the adjacent building wall
      worldAny.bodyInterface.SetLinearVelocity(worldAny.carBodyId, new worldAny.Jolt.Vec3(25, 0, 0));

      const events: ImpactEvent[] = [];
      for (let i = 0; i < 60; i++) {
        world.step(1 / 60, { throttle: 0, brake: 0, steer: 0, handbrake: 0, reverse: false });
        world.consumeImpactEvents(events);
      }

      const hit = events.find((e) => e.closingSpeedKmh >= 40);
      expect(hit).toBeDefined();
      expect(hit!.kind).toBe('static');
      expect(hit!.localX).toBeLessThan(-0.5);
      expect(hit!.inwardX).toBeGreaterThan(0.8);
      expect(hit!.closingSpeedKmh).toBeGreaterThan(50);
    } finally {
      world.dispose();
    }
  });
});
