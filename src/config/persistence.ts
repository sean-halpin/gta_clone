import * as THREE from 'three';
import { CITY_CONFIG, loadCityConfigFromJson, serializeCityConfig } from './cityConfig';

export const STORAGE_KEY_CONFIG = 'gta_clone.cityConfig.v1';
export const STORAGE_KEY_CAMERA = 'gta_clone.camera.v1';
const STORAGE_KEY_STREAMING_MIG = 'gta_clone.streamingDefaultsMig.v4';
const STORAGE_KEY_SWAP_BOUNDARY_MIG = 'gta_clone.swapBoundaryMig.v5';
const STORAGE_KEY_HLOD_MIG = 'gta_clone.threeTierHlodMig.v7';
const STORAGE_KEY_STEP_A_MIG = 'gta_clone.stepAShadowFadeMig.v8';
const STORAGE_KEY_STEP_B_MIG = 'gta_clone.stepBDecoupledShellMig.v9';
const STORAGE_KEY_STAGE_1_MIG = 'gta_clone.stage1NearPriorityAndPackedVerticesMig.v10';
const SAVE_INTERVAL_MS = 3000;

interface SavedCameraPose {
  pos: [number, number, number];
  quat: [number, number, number, number];
  fov: number;
}

function getStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** Restores saved CITY_CONFIG from localStorage before scene initialization. */
export function restoreCityConfig(): boolean {
  const store = getStorage();
  if (!store) return false;
  try {
    const raw = store.getItem(STORAGE_KEY_CONFIG);
    if (!raw) return false;
    const res = loadCityConfigFromJson(raw);
    if (!res.ok) return false;
    // Never auto-enter Drive Mode on page load before Jolt WASM is ready.
    CITY_CONFIG.driving.enabled = false;
    // One-time migration for older saved configs so fade/detail radii stay out in the fog
    // (zero visible pop-in) while keeping CityBatchPool's fast 120 FPS defaults.
    if (!store.getItem(STORAGE_KEY_STREAMING_MIG)) {
      const s = CITY_CONFIG.streaming;
      s.streetDetailRadius = 150;
      s.outerDetailRadius = 165;
      s.outerDetailPadding = 45;
      s.parkedCarRenderRadius = 165;
      s.detailFadeNear = 120;
      s.detailFadeFar = 160;
      s.chunkShellDitherEnabled = false;
      s.chunkFadeDuration = 0.25;
      CITY_CONFIG.streetscape.carFadeDistance = 160;
      store.setItem(STORAGE_KEY_STREAMING_MIG, '1');
      store.setItem(STORAGE_KEY_CONFIG, serializeCityConfig());
    }
    // The audited atomic swap boundary is 280m. Older persisted configs can retain 320m
    // even after the code default changed, making the live browser disagree with audits.
    if (!store.getItem(STORAGE_KEY_SWAP_BOUNDARY_MIG)) {
      CITY_CONFIG.streaming.chunkLoadRadius = 280;
      store.setItem(STORAGE_KEY_SWAP_BOUNDARY_MIG, '1');
      store.setItem(STORAGE_KEY_CONFIG, serializeCityConfig());
    }
    // Pass 3 moves full-detail chunks to the 180m hero ring and extends the shared
    // instanced proxy/horizon ring. Override older persisted 280/320m settings once.
    if (!store.getItem(STORAGE_KEY_HLOD_MIG)) {
      CITY_CONFIG.streaming.lockLoadRadiusToFog = false;
      CITY_CONFIG.streaming.chunkLoadRadius = 180;
      CITY_CONFIG.horizon.lod1ProxyRadiusM = 420;
      CITY_CONFIG.horizon.horizonRadius = 2500;
      CITY_CONFIG.horizon.outerHorizonFadeStart = 1900;
      CITY_CONFIG.horizon.outerHorizonFadeEnd = 2500;
      store.setItem(STORAGE_KEY_HLOD_MIG, '1');
      store.setItem(STORAGE_KEY_CONFIG, serializeCityConfig());
    }
    // Step A keeps existing user-saved configs aligned with the continuous
    // shadow feather and parked-car/contact-shadow fade defaults.
    if (!store.getItem(STORAGE_KEY_STEP_A_MIG)) {
      CITY_CONFIG.lighting.shadowFadeStart = 60;
      CITY_CONFIG.lighting.shadowFadeEnd = 90;
      CITY_CONFIG.streetscape.carFadeDistance = 160;
      store.setItem(STORAGE_KEY_STEP_A_MIG, '1');
      store.setItem(STORAGE_KEY_CONFIG, serializeCityConfig());
    }
    if (!store.getItem(STORAGE_KEY_STEP_B_MIG)) {
      CITY_CONFIG.streaming.chunkLoadRadius = 290;
      CITY_CONFIG.streaming.streetDetailRadius = 165;
      CITY_CONFIG.streaming.outerDetailRadius = 165;
      CITY_CONFIG.streaming.outerDetailPadding = 20;
      CITY_CONFIG.streaming.detailFadeNear = 110;
      CITY_CONFIG.streaming.detailFadeFar = 155;
      CITY_CONFIG.horizon.lod1ProxyRadiusM = 420;
      CITY_CONFIG.lighting.shadowFadeStart = 60;
      CITY_CONFIG.lighting.shadowFadeEnd = 90;
      store.setItem(STORAGE_KEY_STEP_B_MIG, '1');
      store.setItem(STORAGE_KEY_CONFIG, serializeCityConfig());
    }
    // Stage 1 restores the balanced 200m hero ring after the 290m persistent-shell
    // experiment, while retaining the 420m proxy and the established detail fade.
    if (!store.getItem(STORAGE_KEY_STAGE_1_MIG)) {
      CITY_CONFIG.streaming.chunkLoadRadius = 200;
      CITY_CONFIG.streaming.streetDetailRadius = 165;
      CITY_CONFIG.streaming.outerDetailRadius = 165;
      CITY_CONFIG.streaming.detailFadeNear = 110;
      CITY_CONFIG.streaming.detailFadeFar = 155;
      CITY_CONFIG.horizon.lod1ProxyRadiusM = 420;
      CITY_CONFIG.horizon.horizonRadius = 2500;
      store.setItem(STORAGE_KEY_STAGE_1_MIG, '1');
      store.setItem(STORAGE_KEY_CONFIG, serializeCityConfig());
    }
    return true;
  } catch {
    return false;
  }
}

/** Writes the current CITY_CONFIG JSON to localStorage. */
export function saveCityConfig(): void {
  const store = getStorage();
  if (!store) return;
  try {
    store.setItem(STORAGE_KEY_CONFIG, serializeCityConfig());
  } catch {
    // Ignore quota/privacy errors cleanly.
  }
}

/** Clears saved CITY_CONFIG (called by Debug Menu Reset). */
export function clearPersistedConfig(): void {
  const store = getStorage();
  if (!store) return;
  try {
    store.removeItem(STORAGE_KEY_CONFIG);
  } catch {
    // Ignore privacy errors.
  }
}

/** Restores saved camera position, rotation, and FOV if valid. */
export function restoreCameraPose(camera: THREE.PerspectiveCamera): boolean {
  const store = getStorage();
  if (!store) return false;
  try {
    const raw = store.getItem(STORAGE_KEY_CAMERA);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as Partial<SavedCameraPose>;
    if (
      !Array.isArray(parsed.pos) ||
      parsed.pos.length !== 3 ||
      !Array.isArray(parsed.quat) ||
      parsed.quat.length !== 4 ||
      typeof parsed.fov !== 'number'
    ) {
      return false;
    }
    const vals = [...parsed.pos, ...parsed.quat, parsed.fov];
    if (!vals.every((v) => Number.isFinite(v))) return false;
    camera.position.set(parsed.pos[0], parsed.pos[1], parsed.pos[2]);
    camera.quaternion.set(parsed.quat[0], parsed.quat[1], parsed.quat[2], parsed.quat[3]).normalize();
    // Always restore as clean level YXZ yaw/pitch with zero roll so FlyCameraController works cleanly.
    const euler = new THREE.Euler().setFromQuaternion(camera.quaternion, 'YXZ');
    camera.rotation.order = 'YXZ';
    camera.rotation.set(
      Math.max(-Math.PI / 2 + 0.02, Math.min(Math.PI / 2 - 0.02, euler.x)),
      euler.y,
      0,
    );
    camera.fov = Math.max(25, Math.min(110, parsed.fov));
    camera.updateProjectionMatrix();
    return true;
  } catch {
    return false;
  }
}

/** Saves camera pose to localStorage only if it moved meaningfully since last save. */
function serializeCameraPose(camera: THREE.PerspectiveCamera): string {
  const payload: SavedCameraPose = {
    pos: [
      Number(camera.position.x.toFixed(2)),
      Number(camera.position.y.toFixed(2)),
      Number(camera.position.z.toFixed(2)),
    ],
    quat: [
      Number(camera.quaternion.x.toFixed(4)),
      Number(camera.quaternion.y.toFixed(4)),
      Number(camera.quaternion.z.toFixed(4)),
      Number(camera.quaternion.w.toFixed(4)),
    ],
    fov: Number(camera.fov.toFixed(1)),
  };
  return JSON.stringify(payload);
}

/**
 * Low-overhead background session saver:
 * - Zero per-frame work (runs on a 3s interval outside rAF)
 * - Writes only when config is dirty or camera pose actually changed
 * - Flushes automatically on pagehide / beforeunload
 */
export function createSessionSaver(camera: THREE.PerspectiveCamera, isActiveCameraSafe: () => boolean) {
  let configDirty = false;
  let lastSavedConfigJson = '';
  let lastSavedCamJson = '';
  let timer: number | null = null;

  const flush = () => {
    const store = getStorage();
    if (!store) return;
    // Compare serialized CITY_CONFIG every 3s (and on unload) so even hotkey/gamepad
    // mutations (e.g. B/- cameraView, D-Pad stability/headlights, M mute) are always saved.
    const cfgJson = serializeCityConfig();
    if (configDirty || cfgJson !== lastSavedConfigJson) {
      configDirty = false;
      lastSavedConfigJson = cfgJson;
      try {
        store.setItem(STORAGE_KEY_CONFIG, cfgJson);
      } catch {
        // Ignore quota/privacy errors.
      }
    }
    if (isActiveCameraSafe()) {
      const json = serializeCameraPose(camera);
      if (json !== lastSavedCamJson) {
        lastSavedCamJson = json;
        try {
          store.setItem(STORAGE_KEY_CAMERA, json);
        } catch {
          // Ignore quota/privacy errors.
        }
      }
    }
  };

  if (typeof window !== 'undefined') {
    timer = window.setInterval(flush, SAVE_INTERVAL_MS);
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
  }

  return {
    markConfigDirty: () => {
      configDirty = true;
    },
    flush,
    dispose: () => {
      flush();
      if (timer !== null && typeof window !== 'undefined') {
        window.clearInterval(timer);
        timer = null;
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', flush);
        window.removeEventListener('beforeunload', flush);
      }
    },
  };
}
