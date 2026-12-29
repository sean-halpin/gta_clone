import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CITY_CONFIG } from '../src/world/config';
import { CityStreamer } from '../src/world/cityStreamer';
import {
  StyleWindowBatch,
  createInteriorWindowMaterial,
  createStyleInteriorTexture,
  createWindowRng,
} from '../src/world/manhattan/interiorWindows';
import { ARCHITECTURAL_STYLES } from '../src/world/manhattan/types';

describe('interiorWindows', () => {
  it('enforces scene fog parity in every style ShaderMaterial', () => {
    for (const style of ARCHITECTURAL_STYLES) {
      const texture = createStyleInteriorTexture(style);
      expect(texture).toBeInstanceOf(THREE.Texture);

      const material = createInteriorWindowMaterial(style, texture);
      expect(material).toBeInstanceOf(THREE.ShaderMaterial);
      expect(material.fog).toBe(true);
      expect(material.uniforms.uAtlas.value).toBe(texture);
      expect(material.uniforms.fogColor).toBeDefined();
      expect(material.uniforms.fogNear).toBeDefined();
      expect(material.uniforms.fogFar).toBeDefined();
      expect(material.uniforms.uRoomDepth.value).toBeGreaterThan(0);

      expect(material.vertexShader).toContain('aBlindHeight');
      expect(material.vertexShader).toContain('aLightState');
      expect(material.vertexShader).toContain('mvPosition');
      expect(material.vertexShader).toContain('#include <fog_pars_vertex>');
      expect(material.vertexShader).toContain('#include <fog_vertex>');

      expect(material.fragmentShader).toContain('uRoomDepth');
      expect(material.fragmentShader).toContain('unlitBlindBase');
      expect(material.fragmentShader).toContain('uShaderWindowTrim');
      expect(material.fragmentShader).toContain('fwidth(vUv)');
      expect(material.fragmentShader).toContain('evalMullionLayer');
      expect(material.fragmentShader).toContain('uWindowRecessDepth');
      expect(material.fragmentShader).toContain('uBlindParallaxOffset');
      expect(material.fragmentShader).toContain('pillowGrad');
      expect(material.fragmentShader).toContain('#include <fog_pars_fragment>');
      expect(material.fragmentShader).toContain('#include <fog_fragment>');

      material.dispose();
      texture.dispose();
    }
  });

  it('batches windows into a frustum-culled InstancedMesh with bounding sphere and attributes', () => {
    const batch = new StyleWindowBatch('art-deco');
    const rng = createWindowRng(123);

    for (let i = 0; i < 12; i++) {
      batch.addWindow(new THREE.Vector3(i * 4, 10, 0), (i % 4) * (Math.PI / 2), rng);
    }

    expect(batch.getCount()).toBe(12);
    const mesh = batch.finalize();
    expect(mesh).toBeInstanceOf(THREE.InstancedMesh);
    expect(mesh!.count).toBe(12);
    expect(mesh!.frustumCulled).toBe(true);
    expect(mesh!.castShadow).toBe(false);
    expect(mesh!.receiveShadow).toBe(true);
    expect(mesh!.boundingSphere).not.toBeNull();
    expect(mesh!.boundingSphere!.radius).toBeGreaterThan(0);

    const blindAttr = mesh!.geometry.getAttribute('aBlindHeight') as THREE.InstancedBufferAttribute;
    const lightAttr = mesh!.geometry.getAttribute('aLightState') as THREE.InstancedBufferAttribute;
    expect(blindAttr.count).toBe(12);
    expect(lightAttr.count).toBe(12);

    for (let i = 0; i < 12; i++) {
      expect(blindAttr.getX(i)).toBeGreaterThanOrEqual(0);
      expect(blindAttr.getX(i)).toBeLessThanOrEqual(1);
      expect([0, 1]).toContain(lightAttr.getX(i));
    }

    mesh!.geometry.dispose();
    mesh!.dispose();
    batch.dispose();
  });

  it('collapses streamed city windows into global per-style InstancedMeshes under 150 total calls', () => {
    const streamer = new CityStreamer({ ...DEFAULT_CITY_CONFIG, viewRadius: 1 });
    streamer.update(0, 0);

    let totalInstancedMeshes = 0;
    const windowMeshes: THREE.InstancedMesh[] = [];
    streamer.group.traverse((obj) => {
      if (obj instanceof THREE.InstancedMesh) {
        totalInstancedMeshes += 1;
        expect(obj.frustumCulled).toBe(true);
        expect(obj.boundingSphere).not.toBeNull();
        if (obj.name.startsWith('interior-windows-')) {
          windowMeshes.push(obj);
        }
      }
    });

    // At most 4 global window InstancedMeshes (art-deco, beaux-arts, international, storefront).
    expect(windowMeshes.length).toBeGreaterThanOrEqual(1);
    expect(windowMeshes.length).toBeLessThanOrEqual(ARCHITECTURAL_STYLES.length + 1);
    expect(totalInstancedMeshes).toBeLessThanOrEqual(150);
    streamer.dispose();
  });
});
