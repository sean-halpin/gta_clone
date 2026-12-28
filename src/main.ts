import * as THREE from 'three';
import { FlyCameraController } from './controls/flyCamera';
import { setupEnvironment } from './scene/environment';
import { DEFAULT_CITY_CONFIG } from './world/config';
import { CityStreamer } from './world/cityStreamer';

const container = document.getElementById('app');
if (!container) {
  throw new Error('Missing #app container element');
}

const config = DEFAULT_CITY_CONFIG;

const scene = new THREE.Scene();
setupEnvironment(scene, config);

const camera = new THREE.PerspectiveCamera(
  70,
  window.innerWidth / window.innerHeight,
  0.5,
  600,
);
// Start floating above a street intersection looking across the skyline.
camera.position.set(18, 42, 18);

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
container.appendChild(renderer.domElement);

const cityStreamer = new CityStreamer(config);
scene.add(cityStreamer.group);
cityStreamer.update(camera.position.x, camera.position.z);

const flyCamera = new FlyCameraController(camera, renderer.domElement);

function handleResize(): void {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
}
window.addEventListener('resize', handleResize);

const MAX_DT = 0.1;
let lastTime = performance.now();
let rafId = 0;

function animate(now: number): void {
  rafId = requestAnimationFrame(animate);
  const dt = Math.min((now - lastTime) / 1000, MAX_DT);
  lastTime = now;

  flyCamera.update(dt);
  cityStreamer.update(camera.position.x, camera.position.z);

  renderer.render(scene, camera);
}

rafId = requestAnimationFrame(animate);

window.addEventListener('beforeunload', () => {
  cancelAnimationFrame(rafId);
  window.removeEventListener('resize', handleResize);
  flyCamera.dispose();
  cityStreamer.dispose();
  renderer.dispose();
});
