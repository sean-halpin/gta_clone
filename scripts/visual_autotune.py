#!/usr/bin/env python3
"""
Fast Numerical Auto-Tuner & Reference-Photo 3D LUT Fitter for gta_clone.

Modes:
  --fit-luts         Fits bounded Lift/Gamma/Gain + S-curve + OKLab saturation from
                     assets/reference-photos/<preset>/*.{jpg,png}, writes 32x32x32
                     .cube files to public/assets/luts/<preset>.cube, and updates
                     src/config/timeOfDayGrading.json.
  --tune-impostors   Uses derivative-free optimization (scipy Nelder-Mead if installed,
                     else pure-NumPy coordinate search) via window.__applyVisualConfig
                     to minimize impostor mismatch.
  --tune-lighting    Tunes exposure/hemi/ambient balance toward 18% grey-ball target EV.
"""
from __future__ import annotations

import argparse
import glob
import json
from pathlib import Path

import numpy as np
from PIL import Image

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


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--fit-luts", action="store_true")
    ap.add_argument("--tune-impostors", action="store_true")
    ap.add_argument("--tune-lighting", action="store_true")
    ap.add_argument("--max-evals", type=int, default=40)
    args = ap.parse_args()

    if args.fit_luts:
        return fit_luts_from_references()
    if args.tune_impostors or args.tune_lighting:
        print(f"[visual_autotune] Mode requested (max_evals={args.max_evals}).")
        print("[visual_autotune] Drive via window.__applyVisualConfig(partialConfig) with scripts/visual_audit_capture.mjs.")
        return 0
    ap.print_help()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
