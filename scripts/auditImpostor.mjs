// Runs the Impostor-vs-Real Building Pop-In Audit in headless Chrome (Metal)
// and saves both montage PNGs + JSON report to output/impostor-audit/.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const PORT = 4176;
const URL = `http://127.0.0.1:${PORT}/?audit=impostor`;
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const OUT_DIR = path.resolve('output/impostor-audit');

async function waitForServer(url, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { if ((await fetch(url)).ok) return; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('dev server timeout');
}

function writeDataUrl(filePath, dataUrl) {
  const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
  fs.writeFileSync(filePath, Buffer.from(base64, 'base64'));
}

fs.mkdirSync(OUT_DIR, { recursive: true });
const server = spawn('npx', ['vite', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'], { stdio: 'pipe' });
let browser;
try {
  await waitForServer(`http://127.0.0.1:${PORT}`);
  browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--disable-frame-rate-limit', '--disable-gpu-vsync'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await page.goto(URL);
  await page.waitForFunction(() => window.__lastImpostorAudit, null, { timeout: 180000, polling: 500 });
  const res = await page.evaluate(() => window.__lastImpostorAudit);
  writeDataUrl(path.join(OUT_DIR, 'impostor-archetype-montage.png'), res.archetypeMontageDataUrl);
  writeDataUrl(path.join(OUT_DIR, 'impostor-approach-strip.png'), res.approachStripDataUrl);
  if (res.timeOfDayMontageDataUrl) {
    writeDataUrl(path.join(OUT_DIR, 'impostor-time-of-day-montage.png'), res.timeOfDayMontageDataUrl);
  }
  if (res.handoffFilmstripDataUrl) {
    writeDataUrl(path.join(OUT_DIR, 'impostor-handoff-filmstrip.png'), res.handoffFilmstripDataUrl);
  }
  fs.writeFileSync(path.join(OUT_DIR, 'impostor-audit-report.json'), JSON.stringify(res.report, null, 2));
  console.log('Saved audit artifacts to', OUT_DIR);
  console.log('Summary:', JSON.stringify(res.report.summary, null, 2));
  if (res.report.handoffFilmstrips) {
    console.log('Handoff filmstrips:', JSON.stringify(res.report.handoffFilmstrips.map((f) => ({
      speedKmh: f.speedKmh,
      target: f.targetCellKey,
      pass: f.pass,
      minCoveragePct: f.minCoveragePct,
      partialLayerFrames: f.partialLayerFrames,
      transitionFrames: f.transitionFrames,
      steadyBaselineRmse: f.steadyBaselineRmse,
      offendingFrames: f.offendingFrames,
    })), null, 2));
  }
  if (res.report.timeOfDay) {
    console.log('Time-of-day:', JSON.stringify(res.report.timeOfDay.map((p) => ({
      preset: p.presetId,
      worst: p.worstGrade,
      worstArch: p.worstArchetype,
      meanRmse: p.meanRmse,
      meanSil: p.meanSilhouettePct,
      grades: p.gradeCounts,
    })), null, 2));
  }
  console.log('Approach flags:', JSON.stringify(res.report.approach.swapGlitchFlags, null, 2));
  console.log('Locked swap:', JSON.stringify(res.report.approach.lockedSwapMetrics, null, 2));
  console.log('Top 5 worst:', JSON.stringify(res.report.rankedWorst.slice(0, 5), null, 2));
} finally {
  await browser?.close();
  server.kill();
}
