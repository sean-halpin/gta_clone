import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { chromium } from 'playwright-core';

const port = await new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const address = probe.address();
    if (!address || typeof address === 'string') {
      probe.close();
      reject(new Error('Could not reserve a local Vite port for motion audit'));
      return;
    }
    probe.close((error) => error ? reject(error) : resolve(address.port));
  });
});
const baseUrl = `http://127.0.0.1:${port}`;
const outDir = path.resolve('output/motion-audit');
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
fs.mkdirSync(outDir, { recursive: true });

async function waitForServer(timeoutMs = 20_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { if ((await fetch(baseUrl)).ok) return; } catch { /* start-up */ }
    if (server.exitCode !== null) {
      throw new Error(`Vite exited before motion audit was ready (exit ${server.exitCode})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  server.kill();
  throw new Error(`Vite did not start motion audit on its reserved port ${port}`);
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
  const consoleWarnings = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    if (/Failed to load resource: the server responded with a status of 404/i.test(text)) consoleWarnings.push(text);
    else errors.push(`console: ${text}`);
  });
  await page.goto(baseUrl);
  await page.waitForFunction(() => typeof window.__runMotionAudit === 'function', null, { timeout: 60_000 });

  const reports = [];
  for (const mode of ['street-drive', 'rooftop-flyover']) {
    const result = await page.evaluate((auditMode) => window.__runMotionAudit(auditMode), mode);
    const liveRenderBreakdown = result.liveRenderBreakdown ?? await page.evaluate(() => window.__lastRenderBreakdown ?? null);
    const visual = await page.evaluate(async ({ urls, modeName }) => {
      const tileW = 320;
      const tileH = 180;
      const cols = 6;
      const rows = Math.ceil(urls.length / cols);
      const canvas = document.createElement('canvas');
      canvas.width = cols * tileW;
      canvas.height = rows * tileH;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('2D canvas unavailable for contact sheet');
      ctx.fillStyle = '#101820';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      const luminance = [];
      for (let i = 0; i < urls.length; i++) {
        const image = new Image();
        image.src = urls[i];
        await image.decode();
        const x = (i % cols) * tileW;
        const y = Math.floor(i / cols) * tileH;
        ctx.drawImage(image, x, y, tileW, tileH);
        ctx.fillStyle = 'rgba(0,0,0,.78)';
        ctx.fillRect(x, y, 92, 23);
        ctx.fillStyle = '#fff';
        ctx.font = 'bold 13px monospace';
        ctx.fillText(`${modeName} F${String(i).padStart(2, '0')}`, x + 5, y + 16);
        ctx.strokeStyle = '#26323a';
        ctx.lineWidth = 2;
        ctx.strokeRect(x + 1, y + 1, tileW - 2, tileH - 2);
        const tiny = document.createElement('canvas');
        tiny.width = 64;
        tiny.height = 36;
        const tinyCtx = tiny.getContext('2d', { willReadFrequently: true });
        tinyCtx.drawImage(image, 0, 0, 64, 36);
        const pixels = tinyCtx.getImageData(0, 0, 64, 36).data;
        let sum = 0;
        for (let p = 0; p < pixels.length; p += 4) sum += 0.2126 * pixels[p] + 0.7152 * pixels[p + 1] + 0.0722 * pixels[p + 2];
        luminance.push(sum / (64 * 36));
      }
      const deltas = luminance.slice(1).map((value, i) => Math.abs(value - luminance[i]));
      const sorted = [...deltas].sort((a, b) => a - b);
      const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
      const madSorted = deltas.map((d) => Math.abs(d - median)).sort((a, b) => a - b);
      const mad = madSorted.length ? madSorted[Math.floor(madSorted.length / 2)] : 0;
      const spikeThreshold = median + Math.max(12, 6 * mad);
      const spikeFrames = deltas.flatMap((delta, index) => delta > spikeThreshold ? [index + 1] : []);
      for (const index of spikeFrames) {
        const x = (index % cols) * tileW;
        const y = Math.floor(index / cols) * tileH;
        ctx.strokeStyle = '#ff3030';
        ctx.lineWidth = 6;
        ctx.strokeRect(x + 3, y + 3, tileW - 6, tileH - 6);
      }
      return { montagePng: canvas.toDataURL('image/png'), luminance, luminanceDeltas: deltas, medianLuminanceDelta: median, spikeThreshold, spikeFrames };
    }, { urls: result.frameDataUrls, modeName: mode });
    const { frameDataUrls, ...summary } = result;
    const horizonInstanceSamples = summary.frameMetrics.map((frame) => Number(frame.horizonInstances));
    const minHorizonInstances = Math.min(...horizonInstanceSamples);
    const maxHorizonInstances = Math.max(...horizonInstanceSamples);
    const horizonInstanceRetentionPct = maxHorizonInstances > 0
      ? (minHorizonInstances / maxHorizonInstances) * 100
      : 0;
    const horizonFineBoundsCullPctSamples = summary.horizonCullSamples.map((sample) => Number(sample.fineBoundsCulledPct ?? 0));
    const minHorizonCullPct = horizonFineBoundsCullPctSamples.length ? Math.min(...horizonFineBoundsCullPctSamples) : 0;
    const maxHorizonCullPct = horizonFineBoundsCullPctSamples.length ? Math.max(...horizonFineBoundsCullPctSamples) : 0;
    const horizonSectorCullPctSamples = summary.horizonCullSamples.map((sample) => Number(sample.sectorCulledPct ?? 0));
    const minHorizonSectorCullPct = horizonSectorCullPctSamples.length ? Math.min(...horizonSectorCullPctSamples) : 0;
    const maxHorizonSectorCullPct = horizonSectorCullPctSamples.length ? Math.max(...horizonSectorCullPctSamples) : 0;
    const report = {
      ...summary,
      ...visual,
      liveRenderBreakdown,
      frameCount: frameDataUrls.length,
      minHorizonInstances,
      maxHorizonInstances,
      horizonInstanceRetentionPct,
      minHorizonCullPct,
      maxHorizonCullPct,
      minHorizonSectorCullPct,
      maxHorizonSectorCullPct,
      consoleErrors: errors,
      consoleWarnings,
    };
    delete report.montagePng;
    reports.push(report);
    fs.writeFileSync(path.join(outDir, `${mode}.png`), Buffer.from(visual.montagePng.split(',')[1], 'base64'));
    if (liveRenderBreakdown) {
      const profileDir = path.resolve('output/triangle-profile');
      fs.mkdirSync(profileDir, { recursive: true });
      fs.writeFileSync(path.join(profileDir, `${mode}.json`), JSON.stringify(liveRenderBreakdown, null, 2));
    }
    console.log(`${mode}: ${frameDataUrls.length} frames; shell/detail peaks ${summary.maxCommittedShellCells}/${Math.max(...summary.frameMetrics.map((frame) => Number(frame.committedDetailCells)))}; horizon instances ${minHorizonInstances}/${maxHorizonInstances} (${horizonInstanceRetentionPct.toFixed(1)}% retained); submitted sector cull ${minHorizonSectorCullPct.toFixed(1)}–${maxHorizonSectorCullPct.toFixed(1)}%; fine-bounds vertex visibility estimate ${minHorizonCullPct.toFixed(1)}–${maxHorizonCullPct.toFixed(1)}%; missing near props ${Math.max(...summary.frameMetrics.map((frame) => Number(frame.missingNearPropCells)))}; oscillations ${summary.oscillations}; floating-window frames ${summary.floatingWindowFrames}; max programs ${summary.maxPrograms}; max calls ${summary.maxDrawCalls}; luma spikes ${visual.spikeFrames.length}`);
  }
  const reportPath = path.join(outDir, 'report.json');
  fs.writeFileSync(reportPath, JSON.stringify({ viewport: '1280x720', dpr: 1, reports }, null, 2));
  if (errors.length || reports.some((r) =>
    r.floatingWindowFrames > 0 ||
    r.frameMetrics.some((frame) => Number(frame.representationHoles) > 0) ||
    r.maxPrograms > 50 ||
    r.maxDrawCalls > 112 ||
    r.horizonInstanceRetentionPct < 90 ||
    // Sector-specific face removal changes per-sector triangle weights, so a
    // visible seven-sector skyline can have <10% whole-sector savings while
    // still culling safely. Require a real, nontrivial submission reduction.
    r.minHorizonSectorCullPct < 5 ||
    r.minHorizonCullPct < 65 ||
    (r.mode === 'street-drive' && (
      r.maxCommittedShellCells < 25 ||
      r.oscillations !== 0 ||
      r.frameMetrics.some((frame) => Number(frame.missingNearPropCells) > 0)
    ))
  )) {
    throw new Error(`Motion audit failed; inspect ${reportPath}`);
  }
  console.log(`Motion audit passed; artifacts: ${outDir}`);
} finally {
  await browser?.close();
  server.kill();
}
