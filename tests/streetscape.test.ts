import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { CityCellBuilder } from '../src/world/cityBuilder';
import { generateCell } from '../src/world/cityLayout';
import { DEFAULT_CITY_CONFIG } from '../src/world/config';
import { STREET_ELEVATION, StreetscapeLibrary } from '../src/world/streetscape';

describe('streetscape', () => {
  it('enforces metric elevation hierarchy, curb lamps, light pools, exclusive signals, and zero PointLights', () => {
    expect(STREET_ELEVATION.roadY).toBe(0.0);
    expect(STREET_ELEVATION.markingsY).toBe(0.01);
    expect(STREET_ELEVATION.sidewalkHeight).toBe(0.15);
    expect(STREET_ELEVATION.lampCurbInset).toBe(0.45);

    const lib = new StreetscapeLibrary(DEFAULT_CITY_CONFIG);
    const street = lib.buildCellStreetscape(42);

    let instancedCount = 0;
    let pointLights = 0;
    let hasPolygonOffsetMarkings = false;
    let hasAdditiveLightPool = false;

    street.traverse((obj) => {
      if (obj instanceof THREE.PointLight) {
        pointLights += 1;
      }
      if (obj instanceof THREE.InstancedMesh) {
        instancedCount += 1;
        expect(obj.castShadow).toBe(false);
        expect(obj.receiveShadow).toBe(true);
        if (obj.name === 'prop-lamp-pool') {
          const mat = obj.material as THREE.ShaderMaterial;
          expect(mat.blending).toBe(THREE.AdditiveBlending);
          expect(mat.depthWrite).toBe(false);
          expect(mat.uniforms.uFadeStart.value).toBe(45.0);
          expect(mat.uniforms.uFadeEnd.value).toBe(65.0);
          hasAdditiveLightPool = true;
        }
      }
      if (obj instanceof THREE.Mesh && obj.position.y === STREET_ELEVATION.markingsY) {
        const mat = obj.material as THREE.Material;
        if (mat.polygonOffset) {
          hasPolygonOffsetMarkings = true;
        }
      }
    });

    // Exclusive traffic signal states: Avenue = green lit, Cross = red lit, inactive lenses shared & dim.
    const aveGreen = (street.getObjectByName('prop-signal-green-ave') as THREE.InstancedMesh)
      .material as THREE.MeshStandardMaterial;
    const crossRed = (street.getObjectByName('prop-signal-red-cross') as THREE.InstancedMesh)
      .material as THREE.MeshStandardMaterial;
    const dimLenses = (street.getObjectByName('prop-signal-dim-lenses') as THREE.InstancedMesh)
      .material as THREE.MeshStandardMaterial;

    expect(aveGreen.emissiveIntensity).toBe(3.0);
    expect(crossRed.emissiveIntensity).toBe(3.0);
    expect(dimLenses.emissiveIntensity).toBe(0.05);

    expect(street.getObjectByName('prop-lamp-lens')).toBeDefined();
    expect(street.getObjectByName('prop-lamp-cone')).toBeDefined();
    expect(street.getObjectByName('prop-signal-spill')).toBeDefined();
    expect(street.getObjectByName('prop-street-sign-ave')).toBeDefined();
    expect(street.getObjectByName('prop-street-sign-cross')).toBeDefined();
    expect(street.getObjectByName('prop-manhole')).toBeDefined();
    expect(street.getObjectByName('prop-storm-grate')).toBeDefined();
    expect(street.getObjectByName('prop-trash-bin')).toBeDefined();
    expect(pointLights).toBe(0);
    expect(instancedCount).toBeGreaterThanOrEqual(12);
    expect(hasPolygonOffsetMarkings).toBe(true);
    // Distance-gated (>55m) additive floor glow decals seamlessly extend pooled 3D SpotLights.
    expect(hasAdditiveLightPool).toBe(true);

    lib.dispose();
  });

  it('seats built buildings at sidewalk height with parallax retail storefronts', () => {
    const builder = new CityCellBuilder(DEFAULT_CITY_CONFIG);
    const cellData = generateCell(0, 0, DEFAULT_CITY_CONFIG);
    const group = builder.build(cellData);

    const building = group.children.find((c) => c.name.startsWith('manhattan-'));
    expect(building).toBeDefined();
    expect(building!.position.y).toBe(STREET_ELEVATION.sidewalkHeight);

    const storefrontMesh = building!.getObjectByName(
      'interior-windows-storefront',
    ) as THREE.InstancedMesh | undefined;
    expect(storefrontMesh).toBeDefined();
    expect((storefrontMesh!.material as THREE.ShaderMaterial).fog).toBe(true);

    builder.disposeCell(group);
    builder.dispose();
  });
});
