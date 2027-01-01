import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { chromium } from 'playwright-core';

const args = new Set(process.argv.slice(2));
const tagArg = [...args].find((a) => a.startsWith('--tag='));
const tag = tagArg ? tagArg.slice('--tag='.length) : 'latest';
const hardFail = args.has('--hard-fail');

const port = await new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const address = probe.address();
    if (!address || typeof address === 'string') {
      probe.close();
      reject(new Error('Could not reserve a local Vite port for top-down audit'));
      return;
    }
    probe.close((error) => error ? reject(error) : resolve(address.port));
  });
});

const baseUrl = `http://127.0.0.1:${port}`;
const outDir = path.resolve('output/topdown-audit');
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
fs.mkdirSync(outDir, { recursive: true });

async function waitForServer(timeoutMs = 20_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { if ((await fetch(baseUrl)).ok) return; } catch { /* starting */ }
    if (server.exitCode !== null) {
      throw new Error(`Vite exited before top-down audit was ready (exit ${server.exitCode})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  server.kill();
  throw new Error(`Vite did not start top-down audit on port ${port}`);
}

const server = spawn('npx', ['vite', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { stdio: 'pipe' });
let browser;
try {
  await waitForServer();
  browser = await chromium.launch({
    executablePath: chromePath,
    headless: true,
    args: ['--use-gl=angle', '--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--disable-frame-rate-limit', '--disable-gpu-vsync'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    if (!/Failed to load resource: the server responded with a status of 404/i.test(text)) {
      errors.push(`console: ${text}`);
    }
  });
  await page.goto(baseUrl);
  await page.waitForFunction(() => typeof window.__runTopDownAudit === 'function', null, { timeout: 60_000 });

  const result = await page.evaluate(() =>
    window.__runTopDownAudit({ x: 19, y: 280, z: 48, pitchDeg: -88, nudgeMeters: 0.15, nudgeDeg: 0.2 }),
  );

  const metrics = await page.evaluate(async ({ frameAUrl, frameBUrl }) => {
    const loadImg = async (src) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      return img;
    };
    const imgA = await loadImg(frameAUrl);
    const imgB = await loadImg(frameBUrl);
    const w = imgA.naturalWidth;
    const h = imgA.naturalHeight;
    const cA = document.createElement('canvas');
    const cB = document.createElement('canvas');
    cA.width = cB.width = w;
    cA.height = cB.height = h;
    const ctxA = cA.getContext('2d', { willReadFrequently: true });
    const ctxB = cB.getContext('2d', { willReadFrequently: true });
    ctxA.drawImage(imgA, 0, 0);
    ctxB.drawImage(imgB, 0, 0);
    const dataA = ctxA.getImageData(0, 0, w, h).data;
    const dataB = ctxB.getImageData(0, 0, w, h).data;

    // Measure central 50% x 50% crop directly underneath the aerial camera.
    const x0 = Math.floor(w * 0.25);
    const x1 = Math.floor(w * 0.75);
    const y0 = Math.floor(h * 0.25);
    const y1 = Math.floor(h * 0.75);
    const luma = (data, x, y) => {
      const idx = (y * w + x) * 4;
      return 0.2126 * data[idx] + 0.7152 * data[idx + 1] + 0.0722 * data[idx + 2];
    };

    let count = 0;
    let sumAbsDiff = 0;
    let maxDiff = 0;
    let rawGt12 = 0;
    let rawGt24 = 0;
    // Envelope-rejecting flicker metric: ignores 1-2px camera-nudge parallax shifts
    // by comparing Frame B against Frame A's 5x5 local luma envelope.
    let flickerGt12 = 0;
    let flickerGt24 = 0;
    let flickerEnergySum = 0;

    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const a = luma(dataA, x, y);
        const b = luma(dataB, x, y);
        const d = Math.abs(b - a);
        sumAbsDiff += d;
        if (d > maxDiff) maxDiff = d;
        if (d > 12) rawGt12++;
        if (d > 24) rawGt24++;

        let minN = Infinity;
        let maxN = -Infinity;
        for (let ky = -2; ky <= 2; ky++) {
          const sy = Math.max(0, Math.min(h - 1, y + ky));
          for (let kx = -2; kx <= 2; kx++) {
            const sx = Math.max(0, Math.min(w - 1, x + kx));
            const n = luma(dataA, sx, sy);
            if (n < minN) minN = n;
            if (n > maxN) maxN = n;
          }
        }
        const outside = b < minN ? minN - b : b > maxN ? b - maxN : 0;
        flickerEnergySum += outside;
        if (outside > 12) flickerGt12++;
        if (outside > 24) flickerGt24++;
        count++;
      }
    }

    return {
      crop: { x0, y0, x1, y1, width: x1 - x0, height: y1 - y0 },
      meanAbsLumaDiff: sumAbsDiff / count,
      maxAbsLumaDiff: maxDiff,
      rawDiffGt12Pct: (rawGt12 / count) * 100,
      rawDiffGt24Pct: (rawGt24 / count) * 100,
      meanFlickerOutside5x5: flickerEnergySum / count,
      flickerGt12Pct: (flickerGt12 / count) * 100,
      flickerGt24Pct: (flickerGt24 / count) * 100,
    };
  }, { frameAUrl: result.frameAUrl, frameBUrl: result.frameBUrl });

  const pngPath = path.join(outDir, `topdown_${tag}.png`);
  fs.writeFileSync(pngPath, Buffer.from(result.frameAUrl.split(',')[1], 'base64'));
  const report = {
    tag,
    pose: result.pose,
    cameraNear: result.cameraNear,
    cameraFar: result.cameraFar,
    renderStats: result.renderStats,
    committedLod0Cells: result.committedLod0Cells,
    overlappingLod1Cells: result.overlappingLod1Cells,
    metrics,
    screenshotPath: pngPath,
    consoleErrors: errors,
  };
  const reportPath = path.join(outDir, `report_${tag}.json`);
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));

  console.log(
    `[topdown-audit:${tag}] near=${report.cameraNear.toFixed(3)} far=${report.cameraFar} ` +
    `tris=${report.renderStats.triangles} calls=${report.renderStats.drawCalls} progs=${report.renderStats.programs} ` +
    `lod0=${report.committedLod0Cells} lod1Overlap=${report.overlappingLod1Cells} ` +
    `meanDiff=${metrics.meanAbsLumaDiff.toFixed(2)} raw>12=${metrics.rawDiffGt12Pct.toFixed(2)}% ` +
    `flickerOutside5x5=${metrics.meanFlickerOutside5x5.toFixed(3)} flicker>12=${metrics.flickerGt12Pct.toFixed(3)}% ` +
    `flicker>24=${metrics.flickerGt24Pct.toFixed(3)}% -> ${pngPath}`,
  );

  if (errors.length > 0) {
    throw new Error(`Top-down audit had console/page errors: ${errors.join('; ')}`);
  }
  if (hardFail) {
    if (report.overlappingLod1Cells > 0) {
      throw new Error(`Top-down audit failed: ${report.overlappingLod1Cells} LOD1 proxies overlapped committed LOD0 chunks`);
    }
    if (metrics.flickerGt12Pct > 0.25 || metrics.flickerGt24Pct > 0.05) {
      throw new Error(
        `Top-down audit failed: rooftop flicker exceeds threshold (flicker>12=${metrics.flickerGt12Pct.toFixed(3)}%, flicker>24=${metrics.flickerGt24Pct.toFixed(3)}%)`,
      );
    }
    if (report.renderStats.programs > 53 || report.renderStats.drawCalls > 112) {
      throw new Error(
        `Top-down audit failed: budget exceeded (programs=${report.renderStats.programs}, drawCalls=${report.renderStats.drawCalls})`,
      );
    }
  }
} finally {
  await browser?.close();
  server.kill();
}
