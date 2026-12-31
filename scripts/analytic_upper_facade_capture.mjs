import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const port = 4178;
const baseUrl = `http://127.0.0.1:${port}/`;
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const outDir = path.resolve('output/analytic-upper-facade/latest');
const server = spawn('npx', ['vite', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { stdio: 'pipe' });
let browser;

async function waitForServer() {
  const started = Date.now();
  while (Date.now() - started < 20000) {
    try { if ((await fetch(baseUrl)).ok) return; } catch { /* wait for Vite */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Analytic facade browser capture: local Vite server did not start');
}

function savePng(name, dataUrl) {
  const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
  fs.writeFileSync(path.join(outDir, `${name}.png`), Buffer.from(base64, 'base64'));
}

try {
  fs.mkdirSync(outDir, { recursive: true });
  await waitForServer();
  browser = await chromium.launch({
    executablePath: chromePath,
    headless: true,
    args: ['--use-gl=angle', '--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().includes('404')) errors.push(message.text());
  });
  await page.goto(baseUrl);
  await page.waitForFunction(() => typeof window.__captureAnalyticUpperFacadeComparison === 'function', null, { timeout: 60000 });
  await page.waitForTimeout(1000);
  const captures = await page.evaluate(() => window.__captureAnalyticUpperFacadeComparison());
  for (const [name, dataUrl] of Object.entries(captures)) savePng(name, dataUrl);
  fs.writeFileSync(path.join(outDir, 'capture-report.json'), JSON.stringify({
    viewport: '1280x720 DPR 1',
    views: ['upward25m', 'grazingAvenue', 'mid150m'],
    captures: Object.keys(captures),
    browserErrors: errors,
  }, null, 2));
  if (errors.length > 0) throw new Error(`Browser errors: ${errors.join('\n')}`);
  console.log(`[analytic-facade] Saved six before/after PNGs to ${outDir}`);
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
}
