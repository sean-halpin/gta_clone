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
const outDir = path.resolve('output/behind-camera-shadow-audit');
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
  });

  await page.goto(baseUrl);
  await page.waitForFunction(() => typeof window.__calibration?.captureRendererFrame === 'function', null, { timeout: 60_000 });
  // Let initial streaming and shadow map bake settle.
  await page.waitForTimeout(1500);

  // Switch to crisp-morning (strong low-angle directional sun for clear street-canyon shadow contrast).
  const audit = await page.evaluate(async () => {
    window.__calibration.applyPreset('crisp-morning');
    // Stop flyby if active so our sweep owns the camera completely.
    window.__calibration.flybyControl.stop();

    // Sample a sweep of yaw ±35° and nudge forward/backward across 15m along the avenue.
    // Facing away from the default sun (+35° azimuth) so tall rear buildings cast shadows onto the facing facade.
    const basePos = { x: 19, y: 2.5, z: -12 };
    const poses = [];
    const yawSteps = [-35, -25, -15, -5, 0, 5, 15, 25, 35];
    const zNudges = [-7.5, 0, 7.5];
    for (const zNudge of zNudges) {
      for (const yawDeg of yawSteps) {
        poses.push({
          label: `z${zNudge >= 0 ? '+' : ''}${zNudge}_yaw${yawDeg >= 0 ? '+' : ''}${yawDeg}`,
          x: basePos.x,
          y: basePos.y,
          z: basePos.z + zNudge,
          yawDeg,
          pitchDeg: 6,
        });
      }
    }

    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('No 2D context');

    const frames = [];
    const savedImages = {};
    const saveLabels = new Set([
      'z-7.5_yaw-35',
      'z+0_yaw+0',
      'z+7.5_yaw+35',
    ]);

    for (const pose of poses) {
      // Base heading looking roughly -Z/-X (away from sun azimuth ~35° -> heading ~215°)
      const headingRad = ((215 + pose.yawDeg) * Math.PI) / 180;
      const pitchRad = (pose.pitchDeg * Math.PI) / 180;
      const dirX = Math.sin(headingRad) * Math.cos(pitchRad);
      const dirY = Math.sin(pitchRad);
      const dirZ = Math.cos(headingRad) * Math.cos(pitchRad);
      const dataUrl = window.__calibration.captureRendererFrame(
        pose.x,
        pose.y,
        pose.z,
        pose.x + dirX * 50,
        pose.y + dirY * 50,
        pose.z + dirZ * 50,
      );

      const img = new Image();
      img.src = dataUrl;
      await img.decode();
      ctx.drawImage(img, 0, 0, 1280, 720);

      // Measure mean luminance of the lower-center street facade band (away from sky).
      const roi = ctx.getImageData(480, 300, 320, 220).data;
      let sum = 0;
      const count = roi.length / 4;
      for (let i = 0; i < roi.length; i += 4) {
        sum += 0.2126 * roi[i] + 0.7152 * roi[i + 1] + 0.0722 * roi[i + 2];
      }
      const meanLuma = sum / count;
      const stats = window.__calibration.lodRuntimeSnapshot();
      frames.push({
        label: pose.label,
        yawDeg: pose.yawDeg,
        zNudge: pose.z - basePos.z,
        meanLuma: Number(meanLuma.toFixed(2)),
        programs: stats.programs,
        drawCalls: stats.drawCalls,
        sceneTriangles: stats.sceneTriangles,
      });
      if (saveLabels.has(pose.label)) {
        savedImages[pose.label] = dataUrl;
      }
    }

    // Compute max adjacent frame luma delta across the sweep.
    let maxStepDelta = 0;
    let maxStepPair = '';
    for (let i = 1; i < frames.length; i++) {
      // Compare within same zNudge row for pure yaw continuity.
      if (frames[i].zNudge !== frames[i - 1].zNudge) continue;
      const delta = Math.abs(frames[i].meanLuma - frames[i - 1].meanLuma);
      if (delta > maxStepDelta) {
        maxStepDelta = delta;
        maxStepPair = `${frames[i - 1].label} -> ${frames[i].label}`;
      }
    }
    const lumas = frames.map((f) => f.meanLuma);
    const minLuma = Math.min(...lumas);
    const maxLuma = Math.max(...lumas);
    return {
      frames,
      savedImages,
      minLuma,
      maxLuma,
      lumaRange: Number((maxLuma - minLuma).toFixed(2)),
      maxStepDelta: Number(maxStepDelta.toFixed(2)),
      maxStepPair,
      maxPrograms: Math.max(...frames.map((f) => f.programs)),
      maxDrawCalls: Math.max(...frames.map((f) => f.drawCalls)),
    };
  });

  const savedPaths = [];
  for (const [label, dataUrl] of Object.entries(audit.savedImages)) {
    const filePath = path.join(outDir, `${label.replace(/[^a-zA-Z0-9._+-]/g, '_')}.png`);
    fs.writeFileSync(filePath, Buffer.from(dataUrl.split(',')[1], 'base64'));
    savedPaths.push(filePath);
  }
  const report = {
    capturedAt: new Date().toISOString(),
    minLuma: audit.minLuma,
    maxLuma: audit.maxLuma,
    lumaRange: audit.lumaRange,
    maxStepDelta: audit.maxStepDelta,
    maxStepPair: audit.maxStepPair,
    maxPrograms: audit.maxPrograms,
    maxDrawCalls: audit.maxDrawCalls,
    savedPaths,
    errors,
    frames: audit.frames,
  };
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, frames: undefined }, null, 2));
  if (errors.length > 0) {
    process.exitCode = 1;
  }
} finally {
  if (browser) await browser.close();
  server.kill();
}
