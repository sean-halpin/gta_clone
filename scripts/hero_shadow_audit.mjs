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
      reject(new Error('Could not reserve a local Vite port'));
      return;
    }
    probe.close((error) => (error ? reject(error) : resolve(address.port)));
  });
});

const baseUrl = `http://127.0.0.1:${port}`;
const outDir = path.resolve('output/hero-shadow-audit');
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
fs.mkdirSync(outDir, { recursive: true });

async function waitForServer(timeoutMs = 20_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      if ((await fetch(baseUrl)).ok) return;
    } catch {
      /* waiting */
    }
    if (server.exitCode !== null) {
      throw new Error(`Vite exited early with code ${server.exitCode}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  server.kill();
  throw new Error(`Vite did not start on port ${port}`);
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
    if (message.type() === 'error' && !/404/i.test(message.text())) {
      errors.push(`console: ${message.text()}`);
    }
    if (message.type() === 'warning' && /THREE\.WebGL|WebGL:/i.test(message.text())) {
      errors.push(`webgl-warn: ${message.text()}`);
    }
  });

  await page.goto(baseUrl);
  await page.waitForFunction(() => typeof window.__calibration?.captureRendererFrame === 'function', null, { timeout: 60_000 });
  await page.waitForTimeout(1500);

  // Stop flyby, switch to crisp-morning, record baseline before Drive Mode
  const beforeDrive = await page.evaluate(async () => {
    window.__calibration.flybyControl.stop();
    window.__calibration.applyPreset('crisp-morning');
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => requestAnimationFrame(r));
    }
    const stats = window.__calibration.lodRuntimeSnapshot();
    const heroShadow = window.__calibration.driveCar?.heroShadowDebug?.() ?? null;
    return { stats, heroShadow };
  });

  // Enter Drive Mode by pressing 'v' and waiting for GLB hero car + Jolt readiness
  await page.keyboard.press('v');
  await page.waitForFunction(() => window.__calibration.driveCar?.telemetry?.() !== null, null, { timeout: 30_000 });
  await page.waitForTimeout(2500);

  const afterFrames = async (n = 8) => {
    await page.evaluate(async (count) => {
      for (let i = 0; i < count; i++) {
        await new Promise((r) => requestAnimationFrame(r));
      }
    }, n);
  };

  // Capture Crisp Morning resting pose + exact runtime snapshot
  await afterFrames(10);
  const crispInfo = await page.evaluate(() => ({
    heroShadow: window.__calibration.driveCar.heroShadowDebug(),
    shadowDebug: window.__calibration.driveCar.shadowDebug(),
    stats: window.__calibration.lodRuntimeSnapshot(),
    pose: window.__calibration.driveCar.pose(),
  }));
  await page.screenshot({ path: path.join(outDir, 'crisp-morning-idle.png') });

  // Capture sunlit elevated side-3/4 view via Inspector Camera (O) looking at the car shadow on road/crosswalk
  await page.keyboard.press('o');
  await page.evaluate(async () => {
    // Wait for inspector toggle
    for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r));
    // Place inspector slightly up and to the right of the car
    const pose = window.__calibration.driveCar.pose();
    const [cx, cy, cz] = pose.position;
    window.__calibration.setCameraPose?.(cx + 5.8, cy + 4.2, cz - 2.4, cx - 0.5, cy + 0.1, cz);
    // Aim sun slightly along the street with clear elevation so street floor is sunlit
    window.__calibration.applyConfig?.({ lighting: { sunAzimuth: 18, sunElevation: 56 } });
    for (let i = 0; i < 10; i++) await new Promise((r) => requestAnimationFrame(r));
  });
  await afterFrames(6);
  const inspectorInfo = await page.evaluate(() => ({
    heroShadow: window.__calibration.driveCar.heroShadowDebug(),
    stats: window.__calibration.lodRuntimeSnapshot(),
    pose: window.__calibration.driveCar.pose(),
  }));
  await page.screenshot({ path: path.join(outDir, 'sunlit-silhouette-inspector.png') });
  // Exit Inspector Camera back to Drive Mode
  await page.keyboard.press('o');
  await afterFrames(4);

  // Capture 12-frame forward cruise motion sequence
  await page.evaluate(() => {
    window.__calibration.driveCar.setForwardCruiseSpeed(28);
  });
  const motionSamples = [];
  for (let i = 0; i < 12; i++) {
    await afterFrames(3);
    const sample = await page.evaluate(() => ({
      heroShadow: window.__calibration.driveCar.heroShadowDebug(),
      stats: window.__calibration.lodRuntimeSnapshot(),
      pose: window.__calibration.driveCar.pose(),
    }));
    motionSamples.push(sample);
    if (i === 0 || i === 5 || i === 11) {
      await page.screenshot({ path: path.join(outDir, `motion-frame-${String(i).padStart(2, '0')}.png`) });
    }
  }
  await page.evaluate(() => {
    window.__calibration.driveCar.setForwardCruiseSpeed(0);
  });

  // Switch to Golden Hour and capture
  await page.evaluate(() => {
    window.__calibration.applyPreset('golden-hour');
  });
  await afterFrames(12);
  const goldenInfo = await page.evaluate(() => ({
    heroShadow: window.__calibration.driveCar.heroShadowDebug(),
    stats: window.__calibration.lodRuntimeSnapshot(),
    pose: window.__calibration.driveCar.pose(),
  }));
  await page.screenshot({ path: path.join(outDir, 'golden-hour.png') });

  // Switch back to crisp-morning and verify budgets
  const peakCalls = Math.max(
    beforeDrive.stats?.drawCalls ?? 0,
    crispInfo.stats?.drawCalls ?? 0,
    inspectorInfo.stats?.drawCalls ?? 0,
    goldenInfo.stats?.drawCalls ?? 0,
    ...motionSamples.map((m) => m.stats?.drawCalls ?? 0),
  );
  const peakPrograms = Math.max(
    beforeDrive.stats?.programs ?? 0,
    crispInfo.stats?.programs ?? 0,
    inspectorInfo.stats?.programs ?? 0,
    goldenInfo.stats?.programs ?? 0,
    ...motionSamples.map((m) => m.stats?.programs ?? 0),
  );

  const summary = {
    beforeDrive,
    crispInfo,
    inspectorInfo,
    goldenInfo,
    motionSamples: motionSamples.map((m, idx) => ({
      frame: idx,
      z: Number(m.pose.position[2].toFixed(3)),
      heroCalls: m.heroShadow.drawCalls,
      heroPassMs: m.heroShadow.passMs,
      totalCalls: m.stats?.drawCalls ?? null,
      programs: m.stats?.programs ?? null,
      triangles: m.stats?.sceneTriangles ?? null,
    })),
    peakCalls,
    peakPrograms,
    errors,
  };

  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} finally {
  if (browser) await browser.close();
  server.kill();
}
