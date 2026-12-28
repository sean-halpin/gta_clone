import * as THREE from 'three';
import { type CityConfig, getCellSize } from '../world/config';

export function setupEnvironment(scene: THREE.Scene, config: CityConfig): void {
  const skyColor = new THREE.Color(config.skyColor);
  scene.background = skyColor;

  const cellSize = getCellSize(config);
  const maxViewDistance = config.viewRadius * cellSize;
  scene.fog = new THREE.Fog(skyColor, maxViewDistance * 0.45, maxViewDistance * 0.98);

  const hemiLight = new THREE.HemisphereLight(0xdff2ff, 0x6b7280, 0.9);
  hemiLight.position.set(0, 200, 0);
  scene.add(hemiLight);

  const sunLight = new THREE.DirectionalLight(0xfff7e6, 1.1);
  sunLight.position.set(120, 200, 80);
  scene.add(sunLight);
}
