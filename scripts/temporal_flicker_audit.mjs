import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { chromium } from 'playwright-core';

const args = process.argv.slice(2);
const labelIdx = args.indexOf('--label');
const label = labelIdx >= 0 && args[labelIdx + 1] ? args[labelIdx + 1] : 'baseline';
const outDir = path.resolve('output/flicker-audit', label);
fs.mkdirSync(outDir, { recursive: true });

const port = await new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const address = probe.address();
    if (!address || typeof address === 'string') {
      probe.close();
      reject(new Error('Could not reserve a local Vite port'));
      return;
    }
    probe.close((error) => (error ? reject(error) : resolve(address.port)));
  });
});

const baseUrl = `http://127.0.0.1:${port}`;
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

async function waitForServer(timeoutMs = 25_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      if ((await fetch(baseUrl)).ok) return;
    } catch {
      /* waiting */
    }
    if (server.exitCode !== null) {
      throw new Error(`Vite exited before flicker audit was ready (exit ${server.exitCode})`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Vite did not start on port ${port}`);
}

function saveDataUrl(dataUrl, filePath) {
  const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
  fs.writeFileSync(filePath, Buffer.from(base64, 'base64'));
}

const server = spawn('npx', ['vite', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
  stdio: 'pipe',
});

let browser;
try {
  await waitForServer();
  browser = await chromium.launch({
    executablePath: chromePath,
    headless: true,
    args: [
      '--use-gl=angle',
      '--use-angle=metal',
      '--enable-gpu',
      '--ignore-gpu-blocklist',
      '--disable-frame-rate-limit',
      '--disable-gpu-vsync',
    ],
  });

  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !/404/.test(msg.text())) {
      errors.push(`console: ${msg.text()}`);
    }
  });

  await page.goto(baseUrl);
  await page.waitForFunction(
    () => typeof window.__calibration?.captureRendererFrame === 'function',
    null,
    { timeout: 60_000 },
  );

  // Let initial scene compile & settle.
  await page.evaluate(async () => {
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => requestAnimationFrame(r));
    }
  });

  const presets = ['crisp-morning', 'dusk-night'];
  const summary = { label, timestamp: new Date().toISOString(), presets: {}, errors };

  for (const preset of presets) {
    const result = await page.evaluate(async (presetId) => {
      const cal = window.__calibration;
      cal.applyPreset(presetId);

      // Move to elevated avenue camera looking straight down the x=19m canyon toward -Z.
      const startX = 19;
      const startY = 20;
      const startZ = 19;
      const lookY = 6;
      const lookDist = 600;
      const stepM = 0.35;
      const frameCount = 20;

      // Settle streaming, shadow map, and sky PMREM rebake.
      cal.setCamera(startX, startY, startZ, startX, lookY, startZ - lookDist);
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => requestAnimationFrame(r));
      }

      const w = 1280;
      const h = 720;
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });

      const loadImage = (url) =>
        new Promise((resolve, reject) => {
          const img = new Image();
          img.onload = () => resolve(img);
          img.onerror = reject;
          img.src = url;
        });

      const rois = {
        distantRoad: [[Math.round(w * 0.48), Math.round(h * 0.50), Math.round(w * 0.52), Math.round(h * 0.68)]],
        lampHeads: [
          [Math.round(w * 0.455), Math.round(h * 0.52), Math.round(w * 0.485), Math.round(h * 0.72)],
          [Math.round(w * 0.515), Math.round(h * 0.52), Math.round(w * 0.545), Math.round(h * 0.72)],
        ],
        grazingFacades: [
          [Math.round(w * 0.41), Math.round(h * 0.20), Math.round(w * 0.47), Math.round(h * 0.56)],
          [Math.round(w * 0.53), Math.round(h * 0.20), Math.round(w * 0.59), Math.round(h * 0.56)],
        ],
      };

      const inRoi = (x, y, boxes) => {
        for (const [x0, y0, x1, y1] of boxes) {
          if (x >= x0 && x < x1 && y >= y0 && y < y1) return true;
        }
        return false;
      };

      const pixelCount = w * h;
      const meanDeltaAccum = new Float32Array(pixelCount);
      let prevLuma = null;
      const roiDeltas = { distantRoad: [], lampHeads: [], grazingFacades: [] };
      const allFrameStats = [];
      let frame00 = null;
      let frame10 = null;
      const frameTimes = [];

      for (let f = 0; f < frameCount; f++) {
        const z = startZ - f * stepM;
        const t0 = performance.now();
        const url = cal.captureRendererFrame(startX, startY, z, startX, lookY, z - lookDist);
        frameTimes.push(performance.now() - t0);

        if (f === 0) frame00 = url;
        if (f === 10) frame10 = url;

        const img = await loadImage(url);
        ctx.drawImage(img, 0, 0, w, h);
        const rgba = ctx.getImageData(0, 0, w, h).data;
        const luma = new Float32Array(pixelCount);
        for (let i = 0; i < pixelCount; i++) {
          const idx = i * 4;
          luma[i] = 0.2126 * rgba[idx] + 0.7152 * rgba[idx + 1] + 0.0722 * rgba[idx + 2];
        }

        if (prevLuma) {
          let frameMeanSum = 0;
          const roadTmp = [];
          const lampTmp = [];
          const facadeTmp = [];
          for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
              const p = y * w + x;
              const d = Math.abs(luma[p] - prevLuma[p]);
              meanDeltaAccum[p] += d;
              frameMeanSum += d;
              if (inRoi(x, y, rois.distantRoad)) roadTmp.push(d);
              if (inRoi(x, y, rois.lampHeads)) lampTmp.push(d);
              if (inRoi(x, y, rois.grazingFacades)) facadeTmp.push(d);
            }
          }
          const stats = (arr) => {
            arr.sort((a, b) => a - b);
            let sum = 0;
            for (let i = 0; i < arr.length; i++) sum += arr[i];
            const mean = arr.length ? sum / arr.length : 0;
            const p99 = arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * 0.99))] : 0;
            const max = arr.length ? arr[arr.length - 1] : 0;
            return { mean, p99, max };
          };
          const rS = stats(roadTmp);
          const lS = stats(lampTmp);
          const fS = stats(facadeTmp);
          roiDeltas.distantRoad.push(rS);
          roiDeltas.lampHeads.push(lS);
          roiDeltas.grazingFacades.push(fS);
          allFrameStats.push(frameMeanSum / pixelCount);
        }
        prevLuma = luma;
      }

      const avgStat = (list) => {
        const n = list.length || 1;
        return {
          mean: +(list.reduce((s, x) => s + x.mean, 0) / n).toFixed(3),
          p99: +(list.reduce((s, x) => s + x.p99, 0) / n).toFixed(3),
          max: +Math.max(...list.map((x) => x.max)).toFixed(3),
        };
      };

      // Build amplified heatmap (0..255 luma delta mapped with 8x gain so flicker stands out).
      const pairs = frameCount - 1;
      const heatCanvas = document.createElement('canvas');
      heatCanvas.width = w;
      heatCanvas.height = h;
      const hCtx = heatCanvas.getContext('2d');
      const hImg = hCtx.createImageData(w, h);
      for (let i = 0; i < pixelCount; i++) {
        const avgD = meanDeltaAccum[i] / pairs;
        const norm = Math.min(1, avgD / 16.0);
        // Inferno-like gradient: black -> purple -> orange -> yellow-white
        const r = Math.min(255, Math.round(Math.pow(norm, 0.55) * 255 * 1.15));
        const g = Math.min(255, Math.round(Math.pow(Math.max(0, norm - 0.15) / 0.85, 1.3) * 255));
        const b = Math.min(255, Math.round(Math.sin(Math.min(1, norm * 2.0) * Math.PI * 0.5) * 140 * (1 - norm * 0.65)));
        const idx = i * 4;
        hImg.data[idx] = r;
        hImg.data[idx + 1] = g;
        hImg.data[idx + 2] = b;
        hImg.data[idx + 3] = 255;
      }
      hCtx.putImageData(hImg, 0, 0);

      // Draw ROI overlays
      const drawRoi = (boxes, color, text) => {
        hCtx.strokeStyle = color;
        hCtx.lineWidth = 2;
        for (const [x0, y0, x1, y1] of boxes) {
          hCtx.strokeRect(x0, y0, x1 - x0, y1 - y0);
        }
        const [tx, ty] = boxes[0];
        hCtx.fillStyle = 'rgba(0,0,0,0.75)';
        hCtx.fillRect(tx, Math.max(0, ty - 20), 180, 18);
        hCtx.fillStyle = color;
        hCtx.font = 'bold 12px monospace';
        hCtx.fillText(text, tx + 4, Math.max(12, ty - 6));
      };
      drawRoi(rois.distantRoad, '#00ff88', 'DISTANT ROAD (150-600m)');
      drawRoi(rois.lampHeads, '#00c8ff', 'LAMP HEADS (70-160m)');
      drawRoi(rois.grazingFacades, '#ffcc00', 'GRAZING FACADES');

      const diag = cal.optDiagnostics ? cal.optDiagnostics() : {};
      const avgFrameMs = +(frameTimes.reduce((s, x) => s + x, 0) / frameTimes.length).toFixed(2);

      return {
        preset: presetId,
        frameCount,
        stepM,
        fullFrameMeanDelta: +(allFrameStats.reduce((s, x) => s + x, 0) / allFrameStats.length).toFixed(3),
        rois: {
          distantRoad: avgStat(roiDeltas.distantRoad),
          lampHeads: avgStat(roiDeltas.lampHeads),
          grazingFacades: avgStat(roiDeltas.grazingFacades),
        },
        renderer: {
          programs: diag.programs ?? null,
          calls: diag.calls ?? null,
          triangles: diag.triangles ?? null,
          avgCaptureFrameMs: avgFrameMs,
        },
        frame00,
        frame10,
        heatmap: heatCanvas.toDataURL('image/png'),
      };
    }, preset);

    saveDataUrl(result.frame00, path.join(outDir, `${preset}-frame00.png`));
    saveDataUrl(result.frame10, path.join(outDir, `${preset}-frame10.png`));
    saveDataUrl(result.heatmap, path.join(outDir, `${preset}-heatmap.png`));

    const { frame00, frame10, heatmap, ...metrics } = result;
    fs.writeFileSync(path.join(outDir, `${preset}-metrics.json`), JSON.stringify(metrics, null, 2));
    summary.presets[preset] = metrics;
    console.log(`[flicker-audit:${label}] ${preset}:`, JSON.stringify(metrics));
  }

  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(`[flicker-audit:${label}] Saved to ${outDir}`);
} finally {
  if (browser) await browser.close();
  server.kill();
}
