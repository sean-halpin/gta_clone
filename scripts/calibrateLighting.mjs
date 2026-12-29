import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const PORT = 4173;
const URL = `http://127.0.0.1:${PORT}`;
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const OUT_DIR = path.resolve(process.argv[2] ?? 'calibration-out');

const KEYFRAMES = [
  { id: '02-00-night', label: '02:00 Night', hour: 2.0 },
  { id: '06-30-sunrise', label: '06:30 Golden Sunrise', hour: 6.5 },
  { id: '12-00-midday', label: '12:00 Crisp Midday', hour: 12.0 },
  { id: '18-15-golden', label: '18:15 Golden Hour', hour: 18.25 },
  { id: '19-30-blue', label: '19:30 Blue Hour', hour: 19.5 },
  { id: 'overcast-rainy', label: 'Overcast Rainy', preset: 'overcast-rainy' },
];

async function waitForServer(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for dev server at ${url}`);
}

async function waitFrames(page, count = 10) {
  await page.evaluate(
    (n) =>
      new Promise((resolve) => {
        let left = n;
        const tick = () => {
          left -= 1;
          if (left <= 0) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    count,
  );
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const server = spawn('npx', ['vite', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'], {
    stdio: 'pipe',
  });

  let browser;
  try {
    await waitForServer(URL);
    console.log(`[calibrate] Vite ready at ${URL}`);

    const useSwiftShader = process.env.CALIBRATE_SWIFTSHADER === '1' || process.platform !== 'darwin';
    const glArgs = useSwiftShader
      ? ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']
      : ['--use-gl=angle', '--use-angle=metal', '--enable-gpu-rasterization'];

    browser = await chromium.launch({
      executablePath: CHROME_PATH,
      headless: true,
      args: [
        ...glArgs,
        '--enable-webgl',
        '--ignore-gpu-blocklist',
        '--no-sandbox',
      ],
    });

    const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.error('[browser error]', msg.text());
    });

    console.log('[calibrate] Navigating...');
    await page.goto(URL, { waitUntil: 'domcontentloaded' });
    console.log('[calibrate] Waiting for __calibration hook...');
    await page.waitForFunction(() => Boolean(window.__calibration), { timeout: 30000 });
    console.log('[calibrate] Hook ready. Waiting 3 settle frames...');
    await waitFrames(page, 3);

    // Representative street-level avenue canyon view (y = 3.0m) showing shadows, storefronts, lamps, cars & sky.
    await page.evaluate(() => {
      window.__calibration.setCamera(19, 3.0, 48, 19, 10, -40);
    });
    await waitFrames(page, 2);

    const results = [];

    for (const kf of KEYFRAMES) {
      console.log(`[calibrate] Starting ${kf.label}...`);
      await page.evaluate((entry) => {
        if (entry.preset) {
          window.__calibration.applyPreset(entry.preset);
        } else {
          window.__calibration.setTimeOfDay(entry.hour);
        }
        window.__calibration.setCamera(19, 3.0, 48, 19, 10, -40);
      }, kf);
      await waitFrames(page, 3);

      const bal = await page.evaluate(() => window.__calibration.autoBalance(8));
      await waitFrames(page, 1);

      const cfg = await page.evaluate(() => window.__calibration.getConfig());
      const screenshotPath = path.join(OUT_DIR, `calibration-${kf.id}.png`);
      await page.screenshot({ path: screenshotPath });

      results.push({
        id: kf.id,
        label: kf.label,
        meanLuminance: Number(bal.meanLuminance.toFixed(3)),
        p10Luminance: Number(bal.p10Luminance.toFixed(3)),
        clippedRatio: Number(bal.clippedRatio.toFixed(4)),
        iterations: bal.iterations,
        exposure: cfg.lighting.exposure,
        ambientIntensity: cfg.lighting.ambientIntensity,
        hemiIntensity: cfg.lighting.hemiIntensity,
        litWindowBrightness: cfg.interiors.litWindowBrightness,
        bloomThreshold: cfg.bloom.threshold,
        screenshotPath,
      });

      console.log(
        `[calibrate] ${kf.label}: mean=${bal.meanLuminance.toFixed(3)} p10=${bal.p10Luminance.toFixed(3)} clipped=${(bal.clippedRatio * 100).toFixed(2)}% exp=${cfg.lighting.exposure} amb=${cfg.lighting.ambientIntensity} hemi=${cfg.lighting.hemiIntensity} winLit=${cfg.interiors.litWindowBrightness} bloomThr=${cfg.bloom.threshold}`,
      );
    }

    const reportPath = path.join(OUT_DIR, 'calibration-report.json');
    fs.writeFileSync(reportPath, JSON.stringify(results, null, 2));
    console.log(`[calibrate] Saved report to ${reportPath}`);
  } finally {
    await browser?.close();
    server.kill('SIGTERM');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
