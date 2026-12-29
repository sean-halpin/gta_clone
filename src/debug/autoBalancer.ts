import { CITY_CONFIG } from '../config/cityConfig';

const SAMPLE_SIZE = 64;
const CLIP_THRESHOLD = 0.96;

export interface HistogramStats {
  meanLuminance: number;
  p10Luminance: number;
  clippedRatio: number;
}

export interface AutoBalanceTargets {
  targetMeanMin: number;
  targetMeanMax: number;
  targetShadowFloor: number;
  maxClippedRatio: number;
}

export interface AutoBalanceResult extends HistogramStats {
  iterations: number;
  summary: string;
}

export function isNightHour(hour = CITY_CONFIG.lighting.timeOfDay): boolean {
  return hour < 6.0 || hour >= 19.0;
}

export function computeBalanceTargets(isNight: boolean): AutoBalanceTargets {
  if (isNight) {
    return {
      targetMeanMin: 0.24,
      targetMeanMax: 0.32,
      targetShadowFloor: 0.06,
      maxClippedRatio: 0.04,
    };
  }
  return {
    targetMeanMin: 0.45,
    targetMeanMax: 0.55,
    targetShadowFloor: 0.18,
    maxClippedRatio: 0.04,
  };
}

/**
 * Pure helper computing perceptual luminance stats (`0..1`) from an RGBA byte array.
 */
export function analyzeLuminancePixels(rgba: Uint8ClampedArray | number[]): HistogramStats {
  const pixelCount = Math.floor(rgba.length / 4);
  if (pixelCount <= 0) {
    return { meanLuminance: 0, p10Luminance: 0, clippedRatio: 0 };
  }

  const luminances = new Float32Array(pixelCount);
  let sum = 0;
  let clipped = 0;

  for (let i = 0; i < pixelCount; i++) {
    const base = i * 4;
    const r = rgba[base] / 255;
    const g = rgba[base + 1] / 255;
    const b = rgba[base + 2] / 255;
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    luminances[i] = lum;
    sum += lum;
    if (lum > CLIP_THRESHOLD) {
      clipped += 1;
    }
  }

  luminances.sort();
  const p10Index = Math.max(0, Math.min(pixelCount - 1, Math.floor(pixelCount * 0.1)));
  return {
    meanLuminance: sum / pixelCount,
    p10Luminance: luminances[p10Index],
    clippedRatio: clipped / pixelCount,
  };
}

let cachedCanvas: HTMLCanvasElement | null = null;
let cachedCtx: CanvasRenderingContext2D | null = null;

/** Downsamples the WebGL canvas onto an offscreen `64×64` 2D canvas and analyzes luminance. */
export function sampleCanvasHistogram(sourceCanvas: HTMLCanvasElement): HistogramStats {
  if (!cachedCanvas || !cachedCtx) {
    cachedCanvas = document.createElement('canvas');
    cachedCanvas.width = SAMPLE_SIZE;
    cachedCanvas.height = SAMPLE_SIZE;
    cachedCtx = cachedCanvas.getContext('2d', { willReadFrequently: true });
  }
  if (!cachedCtx) {
    return { meanLuminance: 0, p10Luminance: 0, clippedRatio: 0 };
  }

  cachedCtx.drawImage(sourceCanvas, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
  const imageData = cachedCtx.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
  return analyzeLuminancePixels(imageData.data);
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

export interface AutoBalanceOptions {
  canvas: HTMLCanvasElement;
  renderFrame: () => void;
  applyLive: () => void;
  steps?: number;
}

/**
 * Closed-loop lighting auto-balancer (6–10 steps):
 * - Lifts crushed black canyons (`p10Luminance < targetShadowFloor`) via `ambientIntensity` / `hemiIntensity`
 * - Curbs blown-out highlights (`clippedRatio > 0.04`) via `litWindowBrightness` / `bloom.threshold`
 * - Centers mid-tone `meanLuminance` via `exposure`
 */
export async function autoBalanceCurrentLighting(
  options: AutoBalanceOptions,
): Promise<AutoBalanceResult> {
  const { canvas, renderFrame, applyLive, steps = 8 } = options;
  const targets = computeBalanceTargets(isNightHour(CITY_CONFIG.lighting.timeOfDay));

  let stats: HistogramStats = { meanLuminance: 0, p10Luminance: 0, clippedRatio: 0 };
  let iterations = 0;

  for (let i = 0; i < steps; i++) {
    applyLive();
    renderFrame();
    // Sample synchronously right after renderFrame() before the WebGL drawing buffer clears.
    stats = sampleCanvasHistogram(canvas);
    iterations = i + 1;
    await nextFrame();

    let adjusted = false;

    if (stats.p10Luminance < targets.targetShadowFloor) {
      const deficit = targets.targetShadowFloor - stats.p10Luminance;
      CITY_CONFIG.lighting.ambientIntensity = Number(
        clamp(CITY_CONFIG.lighting.ambientIntensity + Math.max(0.06, deficit * 2.2), 0, 1.5).toFixed(2),
      );
      CITY_CONFIG.lighting.hemiIntensity = Number(
        clamp(CITY_CONFIG.lighting.hemiIntensity + Math.max(0.06, deficit * 1.8), 0, 2.0).toFixed(2),
      );
      adjusted = true;
    }

    if (stats.clippedRatio > targets.maxClippedRatio) {
      CITY_CONFIG.interiors.litWindowBrightness = Number(
        clamp(CITY_CONFIG.interiors.litWindowBrightness - 0.08, 0.1, 1.5).toFixed(2),
      );
      CITY_CONFIG.bloom.threshold = Number(
        clamp(CITY_CONFIG.bloom.threshold + 0.06, 0.5, 1.5).toFixed(2),
      );
      adjusted = true;
    }

    if (stats.meanLuminance < targets.targetMeanMin) {
      const step = Math.max(0.06, (targets.targetMeanMin - stats.meanLuminance) * 1.4);
      CITY_CONFIG.lighting.exposure = Number(
        clamp(CITY_CONFIG.lighting.exposure + step, 0.4, 2.0).toFixed(2),
      );
      adjusted = true;
    } else if (stats.meanLuminance > targets.targetMeanMax) {
      const step = Math.max(0.06, (stats.meanLuminance - targets.targetMeanMax) * 1.4);
      CITY_CONFIG.lighting.exposure = Number(
        clamp(CITY_CONFIG.lighting.exposure - step, 0.4, 2.0).toFixed(2),
      );
      adjusted = true;
    }

    if (!adjusted) break;
  }

  applyLive();
  renderFrame();
  const clippedPct = (stats.clippedRatio * 100).toFixed(1);
  return {
    ...stats,
    iterations,
    summary: `Balanced: Mean ${stats.meanLuminance.toFixed(2)} | Shadow p10 ${stats.p10Luminance.toFixed(2)} | Clipped ${clippedPct}%`,
  };
}
