import {
  type HorizonShadowJob,
  type HorizonShadowResult,
  rasterizeHorizonHeights,
} from './horizonShadowSweep';
import { floatToHalf } from './horizonShadowSweep';

const heights = new Float32Array(512 * 512);
let previousLayoutKey = '';

self.addEventListener('message', (event: MessageEvent<{ job: HorizonShadowJob; pixels: Uint16Array<ArrayBuffer> }>) => {
  const { job, pixels } = event.data;
  if (previousLayoutKey !== job.layoutKey) {
    rasterizeHorizonHeights(heights, job);
    previousLayoutKey = job.layoutKey;
  }
  const start = performance.now();
  for (let i = 0, count = job.resolution * job.resolution; i < count; i++) {
    pixels[i] = floatToHalf(heights[i] / 192);
  }
  const result: HorizonShadowResult = { job, pixels, sweepMs: performance.now() - start };
  self.postMessage(result, { transfer: [pixels.buffer] });
});
