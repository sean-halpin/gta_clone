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
  it('creates a reusable procedural atlas texture and shader material per style', () => {
    for (const style of ARCHITECTURAL_STYLES) {
      const texture = createStyleInteriorTexture(style);
      expect(texture).toBeInstanceOf(THREE.Texture);

      const material = createInteriorWindowMaterial(style, texture);
      expect(material).toBeInstanceOf(THREE.ShaderMaterial);
      expect(material.uniforms.uAtlas.value).toBe(texture);
      expect(material.uniforms.uRoomDepth.value).toBeGreaterThan(0);
      expect(material.vertexShader).toContain('aBlindHeight');
      expect(material.vertexShader).toContain('aLightState');
      expect(material.fragmentShader).toContain('uRoomDepth');

      material.dispose();
      texture.dispose();
    }
  });

  it('batches windows into one InstancedMesh with aBlindHeight and aLightState attributes', () => {
    const batch = new StyleWindowBatch('art-deco');
    const rng = createWindowRng(123);

    for (let i = 0; i < 12; i++) {
      batch.addWindow(new THREE.Vector3(i * 4, 10, 0), (i % 4) * (Math.PI / 2), rng);
    }

    expect(batch.getCount()).toBe(12);
    const mesh = batch.finalize();
    expect(mesh).toBeInstanceOf(THREE.InstancedMesh);
    expect(mesh!.count).toBe(12);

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

  it('uses at most one InstancedMesh per architectural style across the entire streamed city', () => {
    const streamer = new CityStreamer({ ...DEFAULT_CITY_CONFIG, viewRadius: 1 });
    streamer.update(0, 0);

    const windowMeshes: THREE.InstancedMesh[] = [];
    streamer.group.traverse((obj) => {
      if (obj instanceof THREE.InstancedMesh && obj.name.startsWith('interior-windows-')) {
        windowMeshes.push(obj);
      }
    });

    expect(windowMeshes.length).toBeGreaterThanOrEqual(1);
    expect(windowMeshes.length).toBeLessThanOrEqual(ARCHITECTURAL_STYLES.length);
    streamer.dispose();
  });
});
