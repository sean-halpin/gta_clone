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
  const { captures, renderMetrics } = await page.evaluate(() => window.__captureAnalyticUpperFacadeComparison());
  for (const [name, dataUrl] of Object.entries(captures)) savePng(name, dataUrl);
  const comparisonGrid = await page.evaluate(async (imageData) => {
    const labels = ['upward25m', 'grazingAvenue', 'mid150m'];
    const tileWidth = 426;
    const tileHeight = 260;
    const canvas = document.createElement('canvas');
    canvas.width = tileWidth * labels.length;
    canvas.height = tileHeight * 2;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Analytic facade comparison grid could not allocate a 2D context');
    context.fillStyle = '#0c1118';
    context.fillRect(0, 0, canvas.width, canvas.height);
    for (let row = 0; row < 2; row++) {
      for (let col = 0; col < labels.length; col++) {
        const key = `${row === 0 ? 'before' : 'after'}_${labels[col]}`;
        const image = new Image();
        image.src = imageData[key];
        await image.decode();
        const x = col * tileWidth;
        const y = row * tileHeight;
        context.drawImage(image, x, y + 20, tileWidth, tileHeight - 20);
        context.fillStyle = '#111922';
        context.fillRect(x, y, tileWidth, 20);
        context.fillStyle = '#eef5fa';
        context.font = 'bold 12px monospace';
        context.fillText(`${row === 0 ? 'BEFORE' : 'ANALYTIC'}  ${labels[col]}`, x + 7, y + 14);
        context.strokeStyle = '#40515c';
        context.lineWidth = 1;
        context.strokeRect(x + 0.5, y + 0.5, tileWidth - 1, tileHeight - 1);
      }
    }
    return canvas.toDataURL('image/png');
  }, captures);
  savePng('comparison-grid', comparisonGrid);
  fs.writeFileSync(path.join(outDir, 'capture-report.json'), JSON.stringify({
    viewport: '1280x720 DPR 1',
    views: ['upward25m', 'grazingAvenue', 'mid150m'],
    captures: [...Object.keys(captures), 'comparison-grid'],
    renderMetrics,
    browserErrors: errors,
  }, null, 2));
  if (errors.length > 0) throw new Error(`Browser errors: ${errors.join('\n')}`);
  console.log(`[analytic-facade] Saved six before/after PNGs to ${outDir}`);
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
}
