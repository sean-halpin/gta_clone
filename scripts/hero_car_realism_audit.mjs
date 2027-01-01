import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { chromium } from 'playwright-core';

const phase = process.argv[2] === 'after' ? 'after' : 'before';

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
const outDir = path.resolve('output/hero-car-realism', phase);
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

  const afterFrames = async (n = 8) => {
    await page.evaluate(async (count) => {
      for (let i = 0; i < count; i++) {
        await new Promise((r) => requestAnimationFrame(r));
      }
    }, n);
  };

  // Stop flyby, apply crisp-morning baseline & read pre-drive stats
  const preDrive = await page.evaluate(async () => {
    window.__calibration.flybyControl.stop();
    window.__calibration.applyPreset('crisp-morning');
    for (let i = 0; i < 6; i++) await new Promise((r) => requestAnimationFrame(r));
    return window.__calibration.lodRuntimeSnapshot();
  });

  // Enter Drive Mode by pressing 'v' and wait for hero GLB + Jolt readiness
  await page.keyboard.press('v');
  await page.waitForFunction(() => window.__calibration.driveCar?.telemetry?.() !== null, null, { timeout: 30_000 });
  await page.waitForTimeout(2500);

  // Measure frame time helper
  const measureFrameStats = async (samples = 24) => {
    return page.evaluate(async (count) => {
      const times = [];
      let last = performance.now();
      for (let i = 0; i < count; i++) {
        await new Promise((r) => requestAnimationFrame(r));
        const now = performance.now();
        times.push(now - last);
        last = now;
      }
      times.sort((a, b) => a - b);
      const mean = times.reduce((s, v) => s + v, 0) / times.length;
      const p95 = times[Math.min(times.length - 1, Math.floor(times.length * 0.95))];
      return {
        frameMsMean: Number(mean.toFixed(2)),
        frameMsP95: Number(p95.toFixed(2)),
        stats: window.__calibration.lodRuntimeSnapshot(),
        heroShadow: window.__calibration.driveCar.heroShadowDebug(),
        shadowDebug: window.__calibration.driveCar.shadowDebug(),
      };
    }, samples);
  };

  // Drive briefly to sit near a crosswalk / curb if needed, then switch to Inspector Camera
  await page.evaluate(() => {
    window.__calibration.driveCar.setForwardCruiseSpeed(0);
    window.__calibration.applyPreset('crisp-morning');
  });
  await afterFrames(10);

  // Switch to Inspector Camera (O) for clean close-up rear-3/4 and front-3/4 shots
  await page.keyboard.press('o');
  await afterFrames(6);

  const pose = await page.evaluate(() => window.__calibration.driveCar.pose());
  const [cx, cy, cz] = pose.position;

  // 1. Day: Rear-3/4 close-up
  await page.evaluate(({ x, y, z }) => {
    window.__calibration.applyPreset('crisp-morning');
    window.__setInspectorPose(x + 2.65, y + 0.82, z - 3.65, x, y + 0.25, z - 0.15);
  }, { x: cx, y: cy, z: cz });
  await afterFrames(12);
  const dayRearMetrics = await measureFrameStats(20);
  await page.screenshot({ path: path.join(outDir, 'day-rear-3q.png') });

  // 2. Day: Front-3/4 close-up
  await page.evaluate(({ x, y, z }) => {
    window.__setInspectorPose(x + 2.75, y + 0.88, z + 3.75, x, y + 0.22, z + 0.25);
  }, { x: cx, y: cy, z: cz });
  await afterFrames(12);
  const dayFrontMetrics = await measureFrameStats(16);
  await page.screenshot({ path: path.join(outDir, 'day-front-3q.png') });

  // 3. Day: Wheel close-up (verify rim albedo/bloom & tire contact patch)
  await page.evaluate(({ x, y, z }) => {
    window.__setInspectorPose(x + 2.15, y - 0.08, z - 1.55, x + 0.65, y - 0.35, z - 1.35);
  }, { x: cx, y: cy, z: cz });
  await afterFrames(10);
  await page.screenshot({ path: path.join(outDir, 'day-wheel-closeup.png') });

  // 4. Dusk/Night: Rear-3/4 close-up (taillight bounce, clearcoat, glass Fresnel, wheel rim bloom)
  await page.evaluate(({ x, y, z }) => {
    window.__calibration.applyPreset('dusk-night');
    window.__setInspectorPose(x + 2.65, y + 0.82, z - 3.65, x, y + 0.25, z - 0.15);
  }, { x: cx, y: cy, z: cz });
  await afterFrames(14);
  const nightRearMetrics = await measureFrameStats(20);
  await page.screenshot({ path: path.join(outDir, 'night-rear-3q.png') });

  // 5. Dusk/Night: Front-3/4 close-up
  await page.evaluate(({ x, y, z }) => {
    window.__setInspectorPose(x + 2.75, y + 0.88, z + 3.75, x, y + 0.22, z + 0.25);
  }, { x: cx, y: cy, z: cz });
  await afterFrames(12);
  const nightFrontMetrics = await measureFrameStats(16);
  await page.screenshot({ path: path.join(outDir, 'night-front-3q.png') });

  // 6. Seam check (165-220m LOD0 <-> LOD1) in Dusk/Night and Day from above the avenue centerline
  await page.evaluate(({ x, z }) => {
    window.__calibration.applyPreset('dusk-night');
    window.__setInspectorPose(x + 2, 118, z - 48, x + 2, 32, z + 195);
  }, { x: cx, z: cz });
  await afterFrames(14);
  const seamNightMetrics = await measureFrameStats(16);
  await page.screenshot({ path: path.join(outDir, 'seam-night.png') });

  await page.evaluate(({ x, z }) => {
    window.__calibration.applyPreset('crisp-morning');
    window.__setInspectorPose(x + 2, 118, z - 48, x + 2, 32, z + 195);
  }, { x: cx, z: cz });
  await afterFrames(14);
  const seamDayMetrics = await measureFrameStats(16);
  await page.screenshot({ path: path.join(outDir, 'seam-day.png') });

  // Exit Inspector Camera
  await page.keyboard.press('o');
  await afterFrames(4);

  const summary = {
    phase,
    pose,
    preDrive,
    dayRearMetrics,
    dayFrontMetrics,
    nightRearMetrics,
    nightFrontMetrics,
    seamNightMetrics,
    seamDayMetrics,
    errors,
  };
  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({
    phase,
    errors,
    preDrive: { programs: preDrive.programs, calls: preDrive.drawCalls, tris: preDrive.sceneTriangles },
    dayRear: { programs: dayRearMetrics.stats.programs, calls: dayRearMetrics.stats.drawCalls, tris: dayRearMetrics.stats.sceneTriangles, ms: dayRearMetrics.frameMsMean },
    nightRear: { programs: nightRearMetrics.stats.programs, calls: nightRearMetrics.stats.drawCalls, tris: nightRearMetrics.stats.sceneTriangles, ms: nightRearMetrics.frameMsMean },
    seamNight: { programs: seamNightMetrics.stats.programs, calls: seamNightMetrics.stats.drawCalls, tris: seamNightMetrics.stats.sceneTriangles, ms: seamNightMetrics.frameMsMean },
    seamDay: { programs: seamDayMetrics.stats.programs, calls: seamDayMetrics.stats.drawCalls, tris: seamDayMetrics.stats.sceneTriangles, ms: seamDayMetrics.frameMsMean },
  }, null, 2));
} finally {
  if (browser) await browser.close();
  server.kill();
}
