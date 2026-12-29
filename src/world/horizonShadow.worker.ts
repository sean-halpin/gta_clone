import {
  type HorizonShadowJob,
  type HorizonShadowResult,
  rasterizeHorizonHeights,
  sweepShadowHeights,
} from './horizonShadowSweep';

const heights = new Float32Array(512 * 512);
const shadow = new Float32Array(512 * 512);
let previousLayoutKey = '';

self.addEventListener('message', (event: MessageEvent<{ job: HorizonShadowJob; pixels: Uint8Array<ArrayBuffer> }>) => {
  const { job, pixels } = event.data;
  if (previousLayoutKey !== job.layoutKey) {
    rasterizeHorizonHeights(heights, job);
    previousLayoutKey = job.layoutKey;
  }
  const azimuth = job.azimuth * Math.PI / 180;
  const elevation = job.elevation * Math.PI / 180;
  const start = performance.now();
  sweepShadowHeights(heights, shadow, pixels, job.resolution, job.texelSize,
    Math.cos(elevation) * Math.sin(azimuth), Math.sin(elevation), Math.cos(elevation) * Math.cos(azimuth));
  const result: HorizonShadowResult = { job, pixels, sweepMs: performance.now() - start };
  self.postMessage(result, { transfer: [pixels.buffer] });
});
