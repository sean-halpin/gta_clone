// Offline Orthographic WebGL G-Buffer Facade & Roof Atlas Baker.
// Launches headless Chromium (Apple Metal ANGLE) against Vite, renders unlit
// PBR data passes directly from ManhattanBuildingGenerator for all 5 archetypes,
// and writes 3 lossless non-premultiplied RGBA PNG atlases + atlas_manifest.json
// into public/assets/impostors/.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';

const OUT_DIR = path.resolve('public/assets/impostors');
const PORT = 4179;
const URL = `http://127.0.0.1:${PORT}/`;
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  const combined = Buffer.concat([typeBuf, data]);
  crcBuf.writeUInt32BE(crc32(combined), 0);
  return Buffer.concat([len, combined, crcBuf]);
}

function encodeRgbaPng(rgba, width, height) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter type None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const compressed = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function waitForServer(url, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for Vite server at ${url}`);
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const vite = spawn('npx', ['vite', '--port', String(PORT), '--strictPort', '--host', '127.0.0.1'], {
    stdio: 'ignore',
    detached: false,
  });

  try {
    await waitForServer(`http://127.0.0.1:${PORT}/`);
    const browser = await chromium.launch({
      executablePath: CHROME_PATH,
      headless: true,
      args: [
        '--use-gl=angle',
        '--use-angle=metal',
        '--enable-gpu',
        '--ignore-gpu-blocklist',
      ],
    });
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
    await page.goto(URL, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof window.__bakeImpostorAtlases === 'function', { timeout: 60000 });

    console.log('[bake_impostor_atlases] Baking orthographic G-buffers on Metal WebGL...');
    const result = await page.evaluate(() => window.__bakeImpostorAtlases());
    const { width, height } = result.manifest;

    const writeAtlas = (fileName, b64) => {
      const rgba = Buffer.from(b64, 'base64');
      const png = encodeRgbaPng(rgba, width, height);
      const outPath = path.join(OUT_DIR, fileName);
      fs.writeFileSync(outPath, png);
      console.log(`[bake_impostor_atlases] Wrote ${outPath} (${width}x${height}, ${(png.length / 1024).toFixed(1)} KB)`);
    };

    writeAtlas('impostor_albedo_ao.png', result.albedoAoBase64);
    writeAtlas('impostor_normal_orm.png', result.normalOrmBase64);
    writeAtlas('impostor_window_mask.png', result.windowMaskBase64);

    const manifestPath = path.join(OUT_DIR, 'atlas_manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(result.manifest, null, 2) + '\n');
    console.log(`[bake_impostor_atlases] Wrote ${manifestPath}`);

    await browser.close();
  } finally {
    vite.kill('SIGTERM');
  }
}

main().catch((err) => {
  console.error('[bake_impostor_atlases] FAILED:', err);
  process.exit(1);
});
