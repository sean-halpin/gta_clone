// Runs the on-rails corridor audit in Chrome and prints the report + render/program breakdown.
// Usage: node scripts/bench400.mjs [out.json] [200|400] [viewportWidth] [viewportHeight] [deviceScaleFactor]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { chromium } from 'playwright-core';

const PORT = 4174;
const requestedSpeed = Number(process.argv[3] ?? 400) === 200 ? 200 : 400;
const viewportWidth = Math.max(640, Number(process.argv[4] ?? 1280));
const viewportHeight = Math.max(480, Number(process.argv[5] ?? 720));
const deviceScaleFactor = Math.max(1, Number(process.argv[6] ?? 1));
const URL = `http://127.0.0.1:${PORT}/?bench=${requestedSpeed}kmh`;
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const OUT = process.argv[2] ?? `benchmarks/bench${requestedSpeed}-out.json`;
fs.mkdirSync('benchmarks', { recursive: true });

async function waitForServer(url, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { if ((await fetch(url)).ok) return; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('dev server timeout');
}

const server = spawn('npx', ['vite', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'], { stdio: 'pipe' });
let browser;
try {
  await waitForServer(`http://127.0.0.1:${PORT}`);
  browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ['--use-gl=angle', '--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--disable-frame-rate-limit', '--disable-gpu-vsync'],
  });
  const page = await browser.newPage({
    viewport: { width: viewportWidth, height: viewportHeight },
    deviceScaleFactor,
  });
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  page.on('console', (msg) => {
    if (msg.text().includes('[cityUploadIdleTrace]')) console.log(msg.text());
    if (msg.text().includes('[heroCrossingMiss]')) console.log(msg.text());
    if (msg.type() === 'warning' && msg.text().includes('CityBatchPool')) console.log('[warn]', msg.text());
  });
  await page.goto(URL);
  await page.waitForFunction(() => window.__lastIntersectionBench, null, { timeout: 600000, polling: 1000 });
  const result = await page.evaluate(() => ({
    report: window.__lastIntersectionBench,
    breakdown: window.__lastRenderBreakdown ?? null,
    viewport: {
      cssWidth: window.innerWidth,
      cssHeight: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio,
      drawingBufferWidth: document.querySelector('canvas')?.width ?? 0,
      drawingBufferHeight: document.querySelector('canvas')?.height ?? 0,
      effectivePixelRatio: (document.querySelector('canvas')?.width ?? 0) / Math.max(1, window.innerWidth),
    },
    gl: (() => {
      const c = document.createElement('canvas').getContext('webgl2');
      const e = c?.getExtension('WEBGL_debug_renderer_info');
      return e ? c.getParameter(e.UNMASKED_RENDERER_WEBGL) : 'unknown';
    })(),
  }));
  fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result.report, (k, v) => (typeof v === 'number' ? Math.round(v * 100) / 100 : v), 1).slice(0, 6000));
  console.log('GL:', result.gl);
} finally {
  await browser?.close();
  server.kill();
}
