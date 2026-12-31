import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const port = 4176;
const baseUrl = `http://127.0.0.1:${port}`;
const outDir = path.resolve('output/stage2-visual-audit');
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
fs.mkdirSync(outDir, { recursive: true });

async function waitForServer(timeoutMs = 20_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { if ((await fetch(baseUrl)).ok) return; } catch { /* start-up */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Vite did not start for Stage 2 visual audit');
}

const server = spawn('npx', ['vite', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { stdio: 'pipe' });
let browser;
try {
  await waitForServer();
  browser = await chromium.launch({
    executablePath: chromePath,
    headless: true,
    args: ['--use-gl=angle', '--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(baseUrl);
  await page.waitForFunction(() => typeof window.__runStage2VisualAudit === 'function', null, { timeout: 60_000 });
  const result = await page.evaluate(() => window.__runStage2VisualAudit());
  const roofStripUrl = await page.evaluate(async (frames) => {
    const tileW = 320;
    const tileH = 180;
    const cols = 4;
    const canvas = document.createElement('canvas');
    canvas.width = cols * tileW;
    canvas.height = Math.ceil(frames.length / cols) * tileH;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas unavailable for rooftop approach strip');
    ctx.fillStyle = '#101820';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    for (let index = 0; index < frames.length; index++) {
      const { distanceM, png } = frames[index];
      const image = new Image();
      image.src = png;
      await image.decode();
      const x = (index % cols) * tileW;
      const y = Math.floor(index / cols) * tileH;
      ctx.drawImage(image, x, y, tileW, tileH);
      ctx.fillStyle = 'rgba(0,0,0,.78)';
      ctx.fillRect(x, y, 108, 24);
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 14px monospace';
      ctx.fillText(`${distanceM} m`, x + 7, y + 17);
      ctx.strokeStyle = '#2c3c46';
      ctx.lineWidth = 2;
      ctx.strokeRect(x + 1, y + 1, tileW - 2, tileH - 2);
    }
    return canvas.toDataURL('image/png');
  }, result.far.roofApproachFrames);

  const savePng = (dataUrl, fileName) => {
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,')) {
      throw new Error(`${fileName} was not captured as a PNG`);
    }
    const bytes = Buffer.from(dataUrl.slice('data:image/png;base64,'.length), 'base64');
    if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) {
      throw new Error(`${fileName} has an invalid PNG signature`);
    }
    const filePath = path.join(outDir, fileName);
    fs.writeFileSync(filePath, bytes);
    return filePath;
  };

  const closePath = savePng(result.closeCorner.png, 'street-corner-depth.png');
  const farPath = savePng(result.far.png, 'horizon-4000m.png');
  const roofPath = savePng(roofStripUrl, 'rooftop-approach-strip.png');
  const { png: _closePng, ...closeMetrics } = result.closeCorner;
  const { png: _farPng, roofApproachFrames, ...farMetrics } = result.far;
  const report = {
    viewport: '1280x720',
    dpr: 1,
    closeCorner: { ...closeMetrics, screenshot: closePath },
    farHorizon: { ...farMetrics, screenshot: farPath },
    rooftopApproach: { distancesM: roofApproachFrames.map((frame) => frame.distanceM), screenshot: roofPath },
    depthOcclusionProbe: result.occlusion,
    consoleErrors: errors,
  };
  const reportPath = path.join(outDir, 'report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));

  if (
    errors.length ||
    !result.occlusion.passed ||
    result.closeCorner.unsafePools.length > 0 ||
    result.closeCorner.missingNearDetailCells > 0 ||
    result.far.visibleInstances < 1000 ||
    result.far.visibleInstanceRetention < 0.9 ||
    result.far.north === 0 || result.far.south === 0 || result.far.east === 0 || result.far.west === 0 ||
    result.closeCorner.programs > 53 || result.far.programs > 53 ||
    result.closeCorner.drawCalls > 112 || result.far.drawCalls > 112 ||
    Math.max(result.closeCorner.uploadPeak, result.far.uploadPeak) > 315 * 1024
  ) {
    throw new Error(`Stage 2 browser audit failed; inspect ${reportPath}`);
  }
  console.log(`Stage 2 visual audit passed; screenshots: ${closePath}, ${roofPath}, ${farPath}`);
} finally {
  await browser?.close();
  server.kill();
}
