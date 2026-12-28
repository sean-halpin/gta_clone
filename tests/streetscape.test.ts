import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { CityCellBuilder } from '../src/world/cityBuilder';
import { generateCell } from '../src/world/cityLayout';
import { DEFAULT_CITY_CONFIG } from '../src/world/config';
import { STREET_ELEVATION, StreetscapeLibrary } from '../src/world/streetscape';

describe('streetscape', () => {
  it('enforces metric elevation hierarchy and non-shadow-casting instanced props without PointLights', () => {
    expect(STREET_ELEVATION.roadY).toBe(0.0);
    expect(STREET_ELEVATION.markingsY).toBe(0.01);
    expect(STREET_ELEVATION.sidewalkHeight).toBe(0.15);

    const lib = new StreetscapeLibrary(DEFAULT_CITY_CONFIG);
    const street = lib.buildCellStreetscape(42);

    let instancedCount = 0;
    let pointLights = 0;
    let hasPolygonOffsetMarkings = false;

    street.traverse((obj) => {
      if (obj instanceof THREE.PointLight) {
        pointLights += 1;
      }
      if (obj instanceof THREE.InstancedMesh) {
        instancedCount += 1;
        expect(obj.castShadow).toBe(false);
        expect(obj.receiveShadow).toBe(true);
      }
      if (obj instanceof THREE.Mesh && obj.position.y === STREET_ELEVATION.markingsY) {
        const mat = obj.material as THREE.Material;
        if (mat.polygonOffset) {
          hasPolygonOffsetMarkings = true;
        }
      }
    });

    expect(pointLights).toBe(0);
    expect(instancedCount).toBeGreaterThanOrEqual(8);
    expect(hasPolygonOffsetMarkings).toBe(true);

    lib.dispose();
  });

  it('seats built buildings cleanly at sidewalk height (y = 0.15m)', () => {
    const builder = new CityCellBuilder(DEFAULT_CITY_CONFIG);
    const cellData = generateCell(0, 0, DEFAULT_CITY_CONFIG);
    const group = builder.build(cellData);

    const building = group.children.find((c) => c.name.startsWith('manhattan-'));
    expect(building).toBeDefined();
    expect(building!.position.y).toBe(STREET_ELEVATION.sidewalkHeight);

    builder.disposeCell(group);
    builder.dispose();
  });
});
