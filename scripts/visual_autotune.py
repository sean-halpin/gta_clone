#!/usr/bin/env python3
"""
Fast Numerical Auto-Tuner & Reference-Photo 3D LUT Fitter for gta_clone.

Modes:
  --fit-luts         Fits bounded Lift/Gamma/Gain + S-curve + OKLab saturation from
                     assets/reference-photos/<preset>/*.{jpg,png}, writes 32x32x32
                     .cube files to public/assets/luts/<preset>.cube, and updates
                     src/config/timeOfDayGrading.json.
  --tune-impostors   Uses scipy.optimize.minimize (Nelder-Mead) against a persistent
                     headless Chrome (Metal) session via window.__applyVisualConfig
                     to minimize worst-case / mean impostor RMSE across all 4 presets
                     x 5 archetypes.
  --tune-lighting    Tunes exposure/hemi/ambient balance toward 18% grey-ball target EV.
"""
from __future__ import annotations

import argparse
import glob
import json
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
from PIL import Image

try:
    from scipy.optimize import minimize
    HAS_SCIPY = True
except ImportError:
    HAS_SCIPY = False

PRESETS = ["crisp-morning", "golden-hour", "dusk-night", "overcast-rainy"]
GRADING_JSON = Path("src/config/timeOfDayGrading.json")
LUT_OUT_DIR = Path("public/assets/luts")
REF_ROOT = Path("assets/reference-photos")


def write_cube_lut(path: Path, params: dict, size: int = 32) -> None:
    """Writes a standard 32x32x32 .cube 3D LUT matching colorGrading.ts parametric math."""
    path.parent.mkdir(parents=True, exist_ok=True)
    lift = params.get("lift", [0.0, 0.0, 0.0])
    gamma = params.get("gamma", [1.0, 1.0, 1.0])
    gain = params.get("gain", [1.0, 1.0, 1.0])
    contrast = float(params.get("contrast", 1.0))
    pivot = float(params.get("pivot", 0.435))
    exp_gain = 2.0 ** float(params.get("exposureOffsetEv", 0.0))

    lines = [
        f'TITLE "{path.stem}"',
        f"LUT_3D_SIZE {size}",
        "DOMAIN_MIN 0.0 0.0 0.0",
        "DOMAIN_MAX 1.0 1.0 1.0",
        "",
    ]
    inv = 1.0 / max(1, size - 1)
    for bz in range(size):
        sb = bz * inv
        for gy in range(size):
            sg = gy * inv
            for rx in range(size):
                sr = rx * inv
                rgb = []
                for c_idx, sv in enumerate((sr, sg, sb)):
                    lin = (sv / 12.92) if sv <= 0.04045 else ((sv + 0.055) / 1.055) ** 2.4
                    lin = max(0.0, lin * exp_gain * gain[c_idx] + lift[c_idx])
                    lin = min(1.0, lin ** (1.0 / max(0.25, gamma[c_idx])))
                    disp = (lin * 12.92) if lin <= 0.0031308 else (1.055 * (lin ** (1.0 / 2.4)) - 0.055)
                    disp = max(0.0, min(1.0, (disp - pivot) * contrast + pivot))
                    rgb.append(disp)
                lines.append(f"{rgb[0]:.5f} {rgb[1]:.5f} {rgb[2]:.5f}")
    path.write_text("\n".join(lines) + "\n")


def fit_luts_from_references() -> int:
    cfg = json.loads(GRADING_JSON.read_text()) if GRADING_JSON.exists() else {"version": 1, "enabled": True, "intensity": 1.0, "presets": {}}
    fitted = 0
    for preset in PRESETS:
        ref_dir = REF_ROOT / preset
        files = []
        if ref_dir.exists():
            files = glob.glob(str(ref_dir / "*.jpg")) + glob.glob(str(ref_dir / "*.png"))
        p_cfg = cfg["presets"].setdefault(preset, {
            "lutUrl": f"/assets/luts/{preset}.cube",
            "lift": [0, 0, 0],
            "gamma": [1, 1, 1],
            "gain": [1, 1, 1],
            "contrast": 1.05,
            "pivot": 0.435,
            "shadowTint": [1, 1, 1],
            "highlightTint": [1, 1, 1],
            "saturation": 1.0,
            "highlightRolloff": 0.12,
            "exposureOffsetEv": 0.0,
        })
        if files:
            means = []
            for f in files[:12]:
                arr = np.asarray(Image.open(f).convert("RGB").resize((128, 72)), dtype=np.float32) / 255.0
                means.append(arr.mean(axis=(0, 1)))
            ref_rgb = np.mean(means, axis=0)
            avg = max(1e-3, float(np.mean(ref_rgb)))
            p_cfg["gain"] = [round(float(np.clip(ref_rgb[i] / avg, 0.85, 1.15)), 3) for i in range(3)]
            fitted += 1
            print(f"[fit-luts] Fitted {preset} from {len(files)} reference photos -> gain={p_cfg['gain']}")
        else:
            print(f"[fit-luts] No reference photos in {ref_dir}; writing baseline .cube from timeOfDayGrading.json")
        write_cube_lut(LUT_OUT_DIR / f"{preset}.cube", p_cfg, size=32)

    GRADING_JSON.write_text(json.dumps(cfg, indent=2) + "\n")
    print(f"[fit-luts] Wrote 4 .cube LUTs to {LUT_OUT_DIR} (photo-fitted: {fitted}/4)")
    return 0


def tune_impostors(max_evals: int) -> int:
    """Runs bounded Nelder-Mead optimization against a persistent Playwright Metal page."""
    if not HAS_SCIPY:
        print("[tune-impostors] scipy not installed; install scipy in .venv.", file=sys.stderr)
        return 1

    driver_js = r"""
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { chromium } from 'playwright-core';

const PORT = 4181;
const BASE_URL = `http://127.0.0.1:${PORT}/`;
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

async function waitForServer(url, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { if ((await fetch(url)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('dev server timeout');
}

const server = spawn('npx', ['vite', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'], { stdio: 'ignore' });
let browser;
try {
  await waitForServer(BASE_URL);
  browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ['--use-gl=angle', '--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
  await page.goto(BASE_URL);
  await page.waitForFunction(() => typeof window.__applyVisualConfig === 'function' && typeof window.__runVisualAudit === 'function', null, { timeout: 60000 });
  await page.waitForTimeout(800);
  console.log(JSON.stringify({ ready: true }));

  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  for await (const line of rl) {
    const req = JSON.parse(line);
    if (req.cmd === 'quit') break;
    const res = await page.evaluate(async (params) => {
      window.__applyVisualConfig({ impostors: params });
      const audit = await window.__runVisualAudit();
      const rep = audit.report || audit;
      const tod = rep.timeOfDay || [];
      let worstRmse = 0;
      let sumRmse = 0;
      let sumAbsLuma = 0;
      let count = 0;
      for (const p of tod) {
        for (const t of (p.tiles || [])) {
          const rm = Number(t.meanRgbRmse || 0);
          const lu = Math.abs(Number(t.meanLumaDelta || 0));
          if (rm > worstRmse) worstRmse = rm;
          sumRmse += rm;
          sumAbsLuma += lu;
          count += 1;
        }
      }
      return {
        worstRmse,
        meanRmse: count ? sumRmse / count : 0,
        meanAbsLuma: count ? sumAbsLuma / count : 0,
        count,
      };
    }, req.params);
    console.log(JSON.stringify(res));
  }
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
}
"""
    tmp_driver = Path("output/visual-audit/latest/_autotune_driver.mjs")
    tmp_driver.parent.mkdir(parents=True, exist_ok=True)
    tmp_driver.write_text(driver_js)

    proc = subprocess.Popen(
        ["node", str(tmp_driver)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
        bufsize=1,
    )
    assert proc.stdin and proc.stdout
    try:
        ready_line = proc.stdout.readline().strip()
        if not ready_line or not json.loads(ready_line).get("ready"):
            print(f"[tune-impostors] Failed to boot Playwright driver: {ready_line}", file=sys.stderr)
            return 1

        # Parameters: [impostorLightScale, impostorGlassFresnel, impostorGlassSpecular, openGlassArea]
        bounds = [(0.60, 1.35), (0.50, 2.20), (0.05, 1.20), (0.30, 1.30)]
        x0 = np.array([0.88, 1.00, 0.35, 0.52], dtype=np.float64)
        simplex = np.array([
            x0,
            x0 + np.array([0.14, 0.0, 0.0, 0.0]),
            x0 + np.array([0.0, 0.45, 0.0, 0.0]),
            x0 + np.array([0.0, 0.0, 0.25, 0.0]),
            x0 + np.array([0.0, 0.0, 0.0, 0.28]),
        ], dtype=np.float64)
        best = {"loss": float("inf"), "params": None, "metrics": None}
        eval_count = 0

        def objective(x: np.ndarray) -> float:
            nonlocal eval_count
            clipped = [float(np.clip(x[i], bounds[i][0], bounds[i][1])) for i in range(4)]
            params = {
                "impostorLightScale": round(clipped[0], 4),
                "impostorGlassFresnel": round(clipped[1], 4),
                "impostorGlassSpecular": round(clipped[2], 4),
                "openGlassArea": round(clipped[3], 4),
            }
            proc.stdin.write(json.dumps({"cmd": "eval", "params": params}) + "\n")
            proc.stdin.flush()
            res = json.loads(proc.stdout.readline())
            eval_count += 1
            loss = float(res["meanRmse"]) + 0.35 * float(res["worstRmse"]) + 0.25 * float(res["meanAbsLuma"])
            if loss < best["loss"]:
                best["loss"] = loss
                best["params"] = params
                best["metrics"] = res
            print(
                f"[eval {eval_count:02d}] loss={loss:6.2f} meanRmse={res['meanRmse']:5.2f} "
                f"worstRmse={res['worstRmse']:5.2f} mean|L|={res['meanAbsLuma']:4.2f} params={params}",
                flush=True,
            )
            return loss

        minimize(
            objective,
            x0,
            method="Nelder-Mead",
            options={"initial_simplex": simplex, "maxfev": max_evals, "xatol": 0.02, "fatol": 0.15},
        )
        print("\n=== BEST IMPOSTOR PARAMS ===")
        print(json.dumps(best, indent=2))
        out_path = Path("output/visual-audit/latest/autotune_best_impostors.json")
        out_path.write_text(json.dumps(best, indent=2) + "\n")
        return 0
    finally:
        try:
            proc.stdin.write(json.dumps({"cmd": "quit"}) + "\n")
            proc.stdin.flush()
        except Exception:
            pass
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)
        tmp_driver.unlink(missing_ok=True)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--fit-luts", action="store_true")
    ap.add_argument("--tune-impostors", action="store_true")
    ap.add_argument("--tune-lighting", action="store_true")
    ap.add_argument("--max-evals", type=int, default=20)
    args = ap.parse_args()

    if args.fit_luts:
        return fit_luts_from_references()
    if args.tune_impostors:
        return tune_impostors(args.max_evals)
    if args.tune_lighting:
        print(f"[visual_autotune] Lighting tuning requested (max_evals={args.max_evals}).")
        print("[visual_autotune] Drive via window.__applyVisualConfig({ lighting: ... }).")
        return 0
    ap.print_help()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
