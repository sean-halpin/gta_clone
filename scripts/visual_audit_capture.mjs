// Real-GPU headless Chrome (Metal) visual audit capture runner.
// Saves look-dev calibration balls, hero views, impostor montages, handoff filmstrips,
// and perf snapshot under output/visual-audit/latest/.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { chromium } from 'playwright-core';

const PORT = await new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const address = probe.address();
    if (!address || typeof address === 'string') {
      probe.close();
      reject(new Error('Could not reserve a local Vite port for visual audit'));
      return;
    }
    probe.close((error) => error ? reject(error) : resolve(address.port));
  });
});
const BASE_URL = `http://127.0.0.1:${PORT}/`;
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const OUT_DIR = path.resolve('output/visual-audit/latest');
const PRESETS = ['crisp-morning', 'golden-hour', 'dusk-night', 'overcast-rainy'];

async function waitForServer(url, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { if ((await fetch(url)).ok) return; } catch { /* retry */ }
    if (server.exitCode !== null) {
      throw new Error(`Vite exited before visual audit was ready (exit ${server.exitCode})`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  server.kill();
  throw new Error(`Vite did not start visual audit on its reserved port ${PORT}`);
}

function writeDataUrl(filePath, dataUrl) {
  const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
  fs.writeFileSync(filePath, Buffer.from(base64, 'base64'));
}

function removeJpegFiles(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const filePath = path.join(dir, entry.name);
    if (entry.isDirectory()) removeJpegFiles(filePath);
    else if (/\.jpe?g$/i.test(entry.name)) fs.rmSync(filePath);
  }
}

fs.mkdirSync(OUT_DIR, { recursive: true });
removeJpegFiles(OUT_DIR);
const server = spawn('npx', ['vite', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'], { stdio: 'pipe' });
let browser;
try {
  await waitForServer(BASE_URL);
  browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ['--use-gl=angle', '--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--disable-frame-rate-limit', '--disable-gpu-vsync'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  page.on('console', (m) => {
    if (m.text().includes('[handoffPriorityTrace]')) console.log(m.text());
    if (m.text().includes('[rooftopTargetMiss]')) console.log(m.text());
    if (m.text().includes('[approachSwapMiss]')) console.log(m.text());
    if (m.type() === 'error') console.log('[browser console]', m.text());
  });
  await page.goto(BASE_URL);
  await page.waitForFunction(() => typeof window.__captureLookDevFrame === 'function' && typeof window.__runVisualAudit === 'function', null, { timeout: 60000 });
  await page.waitForTimeout(800);

  // 1. Look-Dev calibration triad (ungraded + graded) for all 4 presets
  const lookdevMeta = {};
  for (const preset of PRESETS) {
    const res = await page.evaluate((p) => ({
      ungraded: window.__captureLookDevFrame(p, false),
      graded: window.__captureLookDevFrame(p, true),
    }), preset);
    writeDataUrl(path.join(OUT_DIR, `lookdev_${preset}_ungraded.png`), res.ungraded.dataUrl);
    writeDataUrl(path.join(OUT_DIR, `lookdev_${preset}_graded.png`), res.graded.dataUrl);
    lookdevMeta[preset] = res.graded.metadata;
  }
  fs.writeFileSync(path.join(OUT_DIR, 'lookdev_metadata.json'), JSON.stringify(lookdevMeta, null, 2));

  // 2. Hero city views (street-level canyon + elevated skyline) for all 4 presets
  let perfSnapshot = { programs: 0, drawCalls: 0, triangles: 0 };
  for (const preset of PRESETS) {
    for (const cam of ['street', 'skyline']) {
      const res = await page.evaluate(({ p, c }) => window.__captureHeroFrame(p, c), { p: preset, c: cam });
      writeDataUrl(path.join(OUT_DIR, `hero_${preset}_${cam}.png`), res.dataUrl);
      if (cam === 'skyline') {
        fs.writeFileSync(path.join(OUT_DIR, `hero_${preset}_skyline-meta.json`), JSON.stringify(res.perf, null, 2));
      }
      if (preset === 'crisp-morning' && cam === 'street') {
        perfSnapshot = res.perf;
      }
    }
  }
  fs.writeFileSync(path.join(OUT_DIR, 'perf_snapshot.json'), JSON.stringify(perfSnapshot, null, 2));

  // 3. Re-use impostorAudit.ts for 4x5 time-of-day matrix, archetypes, approach strip, & 16-frame handoff filmstrips
  // Both audit entry points start from the same canonical preset and wait for all three baked atlases.
  // Without this, the standalone audit inherited the default 280m fog boundary while this script
  // inherited the last hero preset, producing different camera distances and misleading luma deltas.
  await page.evaluate(() => window.__setColorGradingPreset('crisp-morning'));
  await page.waitForFunction(() => window.__getVisualAuditState?.().atlasReady === true, null, { timeout: 30000 });
  const auditEnvironment = await page.evaluate(() => window.__getVisualAuditState());
  const audit = await page.evaluate(async () => await window.__runVisualAudit());
  audit.report.auditEnvironment = auditEnvironment;
  writeDataUrl(path.join(OUT_DIR, 'impostor-archetype-montage.png'), audit.archetypeMontageDataUrl);
  writeDataUrl(path.join(OUT_DIR, 'impostor-approach-strip.png'), audit.approachStripDataUrl);
  writeDataUrl(path.join(OUT_DIR, 'impostor-time-of-day-montage.png'), audit.timeOfDayMontageDataUrl);
  writeDataUrl(path.join(OUT_DIR, 'impostor-handoff-filmstrip.png'), audit.handoffFilmstripDataUrl);
  fs.writeFileSync(path.join(OUT_DIR, 'impostor-audit-report.json'), JSON.stringify(audit.report, null, 2));
  if (Array.isArray(audit.rawPairs) && audit.rawPairs.length > 0) {
    const pairsDir = path.join(OUT_DIR, 'pairs');
    fs.mkdirSync(pairsDir, { recursive: true });
    const manifest = [];
    for (const pair of audit.rawPairs) {
      const prefix = `pair_${pair.presetId}_${pair.archetypeId}`;
      writeDataUrl(path.join(pairsDir, `${prefix}_real.png`), pair.realDataUrl);
      writeDataUrl(path.join(pairsDir, `${prefix}_impostor.png`), pair.impostorDataUrl);
      writeDataUrl(path.join(pairsDir, `${prefix}_mask.png`), pair.maskDataUrl);
      manifest.push({ presetId: pair.presetId, archetypeId: pair.archetypeId, prefix });
    }
    fs.writeFileSync(path.join(pairsDir, 'pairs_manifest.json'), JSON.stringify(manifest, null, 2));
  }
  if (Array.isArray(audit.phasePairs) && audit.phasePairs.length > 0) {
    const phaseDir = path.join(OUT_DIR, 'phase-pairs');
    fs.mkdirSync(phaseDir, { recursive: true });
    const manifest = [];
    for (const pair of audit.phasePairs) {
      const prefix = `phase_${pair.presetId}_${pair.archetypeId}`;
      writeDataUrl(path.join(phaseDir, `${prefix}_real.png`), pair.realDataUrl);
      writeDataUrl(path.join(phaseDir, `${prefix}_impostor.png`), pair.impostorDataUrl);
      writeDataUrl(path.join(phaseDir, `${prefix}_mask.png`), pair.maskDataUrl);
      manifest.push({ presetId: pair.presetId, archetypeId: pair.archetypeId, prefix });
    }
    fs.writeFileSync(path.join(phaseDir, 'pairs_manifest.json'), JSON.stringify(manifest, null, 2));
  }

  // 4. Elevated Rooftop Flyby Audit (y=85m, pitch -18deg, 120 km/h)
  const rooftop = await page.evaluate(async () => await window.__runRooftopAudit());
  const rooftopMeta = [];
  for (const r of rooftop) {
    writeDataUrl(path.join(OUT_DIR, `rooftop_commit_pre_${r.presetId}.png`), r.preDataUrl);
    writeDataUrl(path.join(OUT_DIR, `rooftop_commit_post_${r.presetId}.png`), r.postDataUrl);
    writeDataUrl(path.join(OUT_DIR, `rooftop_commit_mask_${r.presetId}.png`), r.maskDataUrl);
    r.flybyDataUrls.forEach((d, i) => {
      writeDataUrl(path.join(OUT_DIR, `rooftop_flyby_${r.presetId}_f${String(i).padStart(2, '0')}.png`), d);
    });
    rooftopMeta.push({
      presetId: r.presetId,
      targetCellKey: r.targetCellKey,
      commitCaptured: Boolean(r.commitCaptured),
      commitFrameIdx: r.commitFrameIdx,
      swapDistanceM: r.swapDistanceM,
      targetRect: r.targetRect,
      frameCount: r.flybyDataUrls.length,
      preState: r.preState,
      postState: r.postState,
      targetBlueprint: r.targetBlueprint,
      shaderParity: r.shaderParity,
      termAblations: Object.fromEntries(Object.entries(r.termAblations ?? {}).map(([name, dataUrl]) => {
        const pathName = `rooftop_dusk_term_${name}.png`;
        writeDataUrl(path.join(OUT_DIR, pathName), dataUrl);
        return [name, pathName];
      })),
    });
  }
  fs.writeFileSync(path.join(OUT_DIR, 'rooftop_audit_meta.json'), JSON.stringify(rooftopMeta, null, 2));

  console.log('[visual_audit_capture] Saved bundle to', OUT_DIR);
  console.log('[visual_audit_capture] Perf:', JSON.stringify(perfSnapshot));
} finally {
  await browser?.close();
  server.kill();
}
