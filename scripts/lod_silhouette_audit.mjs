import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const port = 4182;
const url = `http://127.0.0.1:${port}/`;
const outDir = path.resolve('output/lod-silhouette-audit/latest');
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const server = spawn('npx', ['vite', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { stdio: 'pipe' });
let browser;

async function waitForServer(timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { if ((await fetch(url)).ok) return; } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Vite server did not start for LOD silhouette audit');
}

function savePng(name, dataUrl) {
  if (!dataUrl.startsWith('data:image/png;base64,')) throw new Error(`${name} was not exported as PNG`);
  fs.writeFileSync(path.join(outDir, name), Buffer.from(dataUrl.slice('data:image/png;base64,'.length), 'base64'));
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
  page.on('pageerror', (error) => console.error('[lod-audit pageerror]', error.message));
  await page.goto(url);
  await page.waitForFunction(() => typeof window.__calibration?.lodSilhouetteAudit === 'function', null, { timeout: 60000 });
  await page.waitForTimeout(1000);
  const result = await page.evaluate(() => ({
    audit: window.__calibration.lodSilhouetteAudit(),
    runtime: window.__calibration.lodRuntimeSnapshot(),
  }));
  const liveApproach = await page.evaluate(async () => {
    const [{ generateCell }, { DEFAULT_CITY_CONFIG, getCellSize }, { chooseArtDecoCrown, computeTierLayout }, { CITY_CONFIG }, { createSeededRandom }] = await Promise.all([
      import('/src/world/cityLayout.ts'),
      import('/src/world/config.ts'),
      import('/src/world/manhattan/ManhattanBuildingGenerator.ts'),
      import('/src/config/cityConfig.ts'),
      import('/src/world/manhattan/types.ts'),
    ]);
    let target;
    for (let cx = -24; cx <= 24 && !target; cx++) for (let cz = -24; cz <= 24 && !target; cz++) {
      const cell = generateCell(cx, cz, DEFAULT_CITY_CONFIG);
      if (cell.isPark || cell.building.style !== 'art-deco' || cell.building.floorCount < 28) continue;
      const layout = computeTierLayout(cell.building);
      const top = layout.shaftTiers[layout.shaftTiers.length - 1];
      const crown = chooseArtDecoCrown(cell.building.floorCount, createSeededRandom(cell.building.seed ^ 0x3c6ef372), top.widthBays * 4, CITY_CONFIG.crowns);
      if (crown.type !== 'ziggurat' && crown.type !== 'spire') continue;
      target = { cx, cz, centerX: cell.centerX, centerZ: cell.centerZ, cellSize: getCellSize(DEFAULT_CITY_CONFIG), floorCount: cell.building.floorCount, seed: cell.building.seed, crown: crown.type, totalHeight: layout.totalHeight + crown.spireHeight };
    }
    if (!target) throw new Error('Could not find a deterministic Art Deco ziggurat/spire target for live approach capture');
    const distances = [460, 440, 420, 400, 380];
    const frames = [];
    const strip = document.createElement('canvas');
    strip.width = 5 * 320;
    strip.height = 220;
    const ctx = strip.getContext('2d');
    if (!ctx) throw new Error('Could not allocate live approach strip canvas');
    ctx.fillStyle = '#101820';
    ctx.fillRect(0, 0, strip.width, strip.height);
    const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    for (let i = 0; i < distances.length; i++) {
      const distanceM = distances[i];
      const cameraY = Math.max(55, Math.min(115, target.totalHeight * 0.54));
      window.__calibration.setCamera(target.centerX, cameraY, target.centerZ - distanceM,
        target.centerX, Math.min(target.totalHeight * 0.58, cameraY + 25), target.centerZ);
      await delay(1100);
      const liveFrame = window.__calibration.captureRendererFrame(target.centerX, cameraY, target.centerZ - distanceM,
        target.centerX, Math.min(target.totalHeight * 0.58, cameraY + 25), target.centerZ);
      const image = new Image();
      image.src = liveFrame;
      await image.decode();
      ctx.drawImage(image, i * 320, 24, 320, 180);
      ctx.fillStyle = '#e7edf4';
      ctx.font = 'bold 13px monospace';
      const tier = distanceM > CITY_CONFIG.horizon.lod1ProxyRadiusM ? 'LOD2' : 'LOD1';
      ctx.fillText(`${distanceM} m · ${tier}`, i * 320 + 8, 17);
      frames.push({ distanceM, tier, targetCell: `${target.cx},${target.cz}` });
    }
    return { target, frames, dataUrl: strip.toDataURL('image/png') };
  });
  savePng('lod-silhouette-montage.png', result.audit.montageDataUrl);
  savePng('lod-approach-strip.png', result.audit.approachStripDataUrl);
  savePng('live-lod-approach-strip.png', liveApproach.dataUrl);
  const { montageDataUrl, approachStripDataUrl, ...audit } = result.audit;
  const report = {
    generatedAt: new Date().toISOString(),
    source: 'Browser Canvas2D raster projection of canonical shared macro massing boxes; this is a geometric silhouette check, not a live gameplay screenshot.',
    gates: { maxSilhouetteMismatchPct: 3, maxTopHeightDeltaPct: 2 },
    audit,
    liveApproach: { target: liveApproach.target, frames: liveApproach.frames, capture: 'Actual renderer canvas after the camera advanced through 460m→380m toward one deterministic ziggurat/spire cell.' },
    runtime: result.runtime,
  };
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ pass: audit.pass, pairs: audit.pairs, runtime: result.runtime, outDir }, null, 2));
  if (!audit.pass) process.exitCode = 1;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
}
