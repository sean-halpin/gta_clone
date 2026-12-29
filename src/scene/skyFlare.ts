import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { ATMOSPHERE_UNIFORMS, WEATHER_TILE_METERS } from '../lighting/atmosphere';
import { generateCell } from '../world/cityLayout';
import { type CityConfig, getCellSize } from '../world/config';
import { computeRooftopSilhouetteBoxes, computeTierLayout } from '../world/manhattan/ManhattanBuildingGenerator';
import { METRIC } from '../world/manhattan/types';
import { RENDER_ORDER } from '../rendering/renderOrder';

const FLARE_VERTEX = /* glsl */ `
attribute vec4 aFlare; // axis position, radius, aspect, shape
uniform vec2 uScreenSun;
uniform float uAspect;
varying vec2 vFlareUv;
varying float vShape;
void main() {
  vec2 size = vec2(aFlare.y * aFlare.z / uAspect, aFlare.y);
  gl_Position = vec4(uScreenSun * aFlare.x + position.xy * size, 1.0, 1.0);
  vFlareUv = position.xy * 2.0;
  vShape = aFlare.w;
}
`;

const FLARE_FRAGMENT = /* glsl */ `
uniform float uFlareOpacity;
varying vec2 vFlareUv;
varying float vShape;
void main() {
  vec2 p = abs(vFlareUv);
  float r = length(p);
  float alpha;
  vec3 tint;
  if (vShape < 0.5) {
    alpha = exp(-p.y * 8.0) * pow(max(1.0 - p.x, 0.0), 2.4);
    tint = vec3(0.75, 0.86, 1.0);
  } else if (vShape < 1.5) {
    float hex = max(p.x, dot(p, vec2(0.50, 0.866)));
    alpha = (1.0 - smoothstep(0.70, 0.93, hex)) * (0.32 + 0.42 * smoothstep(0.3, 0.75, hex));
    tint = vec3(0.62, 0.79, 0.74);
  } else {
    alpha = exp(-abs(r - 0.70) * 11.0) * (1.0 - smoothstep(0.74, 1.0, r)) * 0.57;
    tint = vec3(1.0, 0.69, 0.48);
  }
  gl_FragColor = vec4(tint, alpha * uFlareOpacity);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export type FarSunOcclusion = (position: THREE.Vector3, direction: THREE.Vector3) => boolean;

export class SkyFlare {
  readonly mesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  private readonly ray = new THREE.Ray();
  private readonly bounds = new THREE.Box3();
  private readonly scratch = new THREE.Vector3();
  private readonly forward = new THREE.Vector3();
  private readonly screen = new THREE.Vector3();
  private opacity = 0;
  private clear = false;
  private lastCheck = -Infinity;

  constructor(private readonly config: CityConfig) {
    const base = new THREE.PlaneGeometry(1, 1);
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.setIndex(base.index);
    geometry.setAttribute('position', base.getAttribute('position'));
    geometry.setAttribute('aFlare', new THREE.InstancedBufferAttribute(new Float32Array([
      1.00, 0.035, 18.0, 0, 0.72, 0.11, 1.0, 2, 0.40, 0.045, 1.0, 1,
      -0.15, 0.18, 1.0, 1, -0.48, 0.072, 1.0, 2, -0.85, 0.13, 1.0, 1,
    ]), 4));
    geometry.instanceCount = 6;
    base.dispose();

    const material = new THREE.ShaderMaterial({
      uniforms: {
        uScreenSun: { value: new THREE.Vector2() },
        uAspect: { value: 1 },
        uFlareOpacity: { value: 0 },
      },
      vertexShader: FLARE_VERTEX,
      fragmentShader: FLARE_FRAGMENT,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      blending: THREE.AdditiveBlending,
    });
    this.mesh = new THREE.Mesh(geometry, material);
    this.mesh.name = 'sky-lens-flare';
    this.mesh.renderOrder = RENDER_ORDER.TRANSPARENT_OVERLAY;
    this.mesh.frustumCulled = false;
    this.mesh.receiveShadow = false;
    this.mesh.castShadow = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.updateMatrix();
    this.mesh.visible = false;
  }

  update(camera: THREE.PerspectiveCamera, sun: THREE.Vector3, day: number, dt: number, time: number,
    farOccluded?: FarSunOcclusion): void {
    const config = CITY_CONFIG.skyDome;
    camera.getWorldDirection(this.forward);
    if (!config.enabled || !config.lensFlareEnabled || sun.y <= 0.0 ||
        day < 0.03 || this.forward.dot(sun) < 0.15) {
      this.mesh.visible = false;
      this.opacity = 0;
      this.lastCheck = -Infinity;
      return;
    }
    this.screen.copy(camera.position).addScaledVector(sun, 500).project(camera);
    const edge = Math.max(Math.abs(this.screen.x), Math.abs(this.screen.y));
    if (edge >= 1.19) {
      this.mesh.visible = false;
      this.opacity = 0;
      this.lastCheck = -Infinity;
      return;
    }

    if (time - this.lastCheck >= 0.065) {
      this.lastCheck = time;
      this.clear = !this.nearOccluded(camera.position, sun) && !farOccluded?.(camera.position, sun);
    }
    const cloud = ATMOSPHERE_UNIFORMS.uCloudCoverage.value;
    const texture = ATMOSPHERE_UNIFORMS.uWeatherMap.value as THREE.DataTexture | null;
    let transmission = 1;
    if (cloud > 0 && texture) {
      const wind = ATMOSPHERE_UNIFORMS.uCloudWind.value;
      const t = Math.max(0, config.cloudBase - camera.position.y) / Math.max(0.08, sun.y);
      const metreX = camera.position.x + sun.x * t + wind.x;
      const metreZ = camera.position.z + sun.z * t + wind.y;
      const weatherTile = WEATHER_TILE_METERS;
      const u = metreX / weatherTile;
      const v = metreZ / weatherTile;
      const x = Math.floor((u - Math.floor(u)) * 128);
      const y = Math.floor((v - Math.floor(v)) * 128);
      const weather = (texture.image.data as Uint8Array)[(y * 128 + x) * 2] / 255;
      const density = THREE.MathUtils.smoothstep(weather, 0.82 - cloud * 0.70, 1.07 - cloud * 0.70);
      transmission = Math.exp(-density * config.cloudDensity * config.stormAbsorption * 2.4);
    }
    const edgeFade = 1 - THREE.MathUtils.smoothstep(edge, 0.84, 1.19);
    const target = this.clear ? config.lensFlareIntensity * day * edgeFade * transmission : 0;
    this.opacity = THREE.MathUtils.lerp(this.opacity, target, 1 - Math.exp(-dt * 13));
    const u = this.mesh.material.uniforms;
    u.uScreenSun.value.set(this.screen.x, this.screen.y);
    u.uAspect.value = camera.aspect;
    u.uFlareOpacity.value = this.opacity;
    this.mesh.visible = this.opacity > 0.001;
  }

  private nearOccluded(origin: THREE.Vector3, direction: THREE.Vector3): boolean {
    const pitch = getCellSize(this.config);
    const half = this.config.buildingSize * 0.5;
    const cx = Math.round(origin.x / pitch);
    const cz = Math.round(origin.z / pitch);
    this.ray.set(origin, direction);
    const intersects = (x: number, z: number, width: number, depth: number, bottom: number, top: number) => {
      this.bounds.min.set(x - width * 0.5, bottom, z - depth * 0.5);
      this.bounds.max.set(x + width * 0.5, top, z + depth * 0.5);
      return this.ray.intersectBox(this.bounds, this.scratch) !== null;
    };
    const sidewalk = CITY_CONFIG.streetscape.sidewalkHeight;
    for (let z = cz - 4; z <= cz + 4; z++) {
      for (let x = cx - 4; x <= cx + 4; x++) {
        const wx = x * pitch;
        const wz = z * pitch;
        if (!intersects(wx, wz, 2 * half + 2, 2 * half + 2, 0, 170)) continue;
        const { building } = generateCell(x, z, this.config);
        const layout = computeTierLayout(building);
        if (intersects(wx, wz, 2 * half, 2 * half, sidewalk, layout.baseHeight + sidewalk)) return true;
        for (const tier of layout.shaftTiers) {
          if (intersects(wx + tier.offsetX, wz + tier.offsetZ, tier.widthBays * METRIC.bayWidth,
            tier.depthBays * METRIC.bayWidth, tier.startY + sidewalk, tier.startY + tier.height + sidewalk)) return true;
        }
        for (const crown of computeRooftopSilhouetteBoxes(building, layout)) {
          if (intersects(wx + crown.offsetX, wz + crown.offsetZ, crown.width, crown.depth,
            crown.bottomY + sidewalk, crown.bottomY + crown.height + sidewalk)) return true;
        }
      }
    }
    return false;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}
