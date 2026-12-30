#!/usr/bin/env python3
"""Measure translation/scale alignment and vertical-band error in visual audit pairs."""
import argparse
import json
from pathlib import Path

import numpy as np
from PIL import Image


def load_rgb(path: Path) -> np.ndarray:
    return np.asarray(Image.open(path).convert('RGB'), dtype=np.float32)


def resize_axis(image: np.ndarray, sx: float, sy: float) -> np.ndarray:
    h, w = image.shape[:2]
    out = Image.fromarray(np.clip(image, 0, 255).astype(np.uint8)).resize(
        (max(1, round(w * sx)), max(1, round(h * sy))), Image.Resampling.BILINEAR
    )
    arr = np.asarray(out, dtype=np.float32)
    canvas = np.zeros_like(image)
    ox = max(0, (w - arr.shape[1]) // 2)
    oy = max(0, (h - arr.shape[0]) // 2)
    ww = min(w - ox, arr.shape[1])
    hh = min(h - oy, arr.shape[0])
    canvas[oy:oy + hh, ox:ox + ww] = arr[:hh, :ww]
    return canvas


def score(real: np.ndarray, imp: np.ndarray, mask: np.ndarray) -> tuple[float, float, int]:
    a = real[mask].reshape(-1)
    b = imp[mask].reshape(-1)
    if a.size < 30:
        return -1.0, float('inf'), int(a.size // 3)
    ac = a - a.mean()
    bc = b - b.mean()
    denom = float(np.linalg.norm(ac) * np.linalg.norm(bc))
    corr = float(np.dot(ac, bc) / denom) if denom else 0.0
    rmse = float(np.sqrt(np.mean((a - b) ** 2)))
    return corr, rmse, int(a.size // 3)


def analyze(real: np.ndarray, imp: np.ndarray, mask: np.ndarray) -> dict:
    h, w = mask.shape
    base = np.sqrt(np.mean((real[mask] - imp[mask]) ** 2)) if mask.any() else 0.0
    best = (-2.0, float('inf'), 0, 0, 1.0, 1.0)
    for sy in np.arange(0.94, 1.061, 0.01):
        for sx in np.arange(0.94, 1.061, 0.01):
            scaled = resize_axis(imp, float(sx), float(sy))
            for dy in range(-8, 9):
                for dx in range(-8, 9):
                    x0, x1 = max(0, dx), min(w, w + dx)
                    y0, y1 = max(0, dy), min(h, h + dy)
                    if x1 <= x0 or y1 <= y0:
                        continue
                    shifted = scaled[y0 - dy:y1 - dy, x0 - dx:x1 - dx]
                    m = mask[y0:y1, x0:x1]
                    corr, rmse, _ = score(real[y0:y1, x0:x1], shifted, m)
                    if corr > best[0]:
                        best = (corr, rmse, dx, dy, float(sx), float(sy))
    # Bands are normalized over the building mask's vertical extent, so they remain meaningful
    # across the 128 px TOD crops and larger archetype captures.
    ys = np.where(mask.any(axis=1))[0]
    bands = {}
    if ys.size:
        lo, hi = int(ys.min()), int(ys.max()) + 1
        for name, a, b in [('podium', 0.0, 0.18), ('midShaft', 0.18, 0.72), ('crown', 0.72, 0.92), ('roof', 0.92, 1.0)]:
            y0, y1 = lo + round((hi - lo) * a), max(lo + 1, lo + round((hi - lo) * b))
            m = mask[y0:y1]
            bands[name] = round(float(np.sqrt(np.mean((real[y0:y1][m] - imp[y0:y1][m]) ** 2))), 3) if m.any() else None
    return {
        'baseRgbRmse': round(float(base), 3),
        'best': {'correlation': round(best[0], 5), 'rgbRmse': round(best[1], 3), 'dx': best[2], 'dy': best[3], 'scaleX': round(best[4], 3), 'scaleY': round(best[5], 3)},
        'bandRgbRmse': bands,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--input', type=Path, required=True)
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    pair_dir = args.input / 'phase-pairs'
    if not pair_dir.exists():
        pair_dir = args.input / 'pairs'
    manifest = json.loads((pair_dir / 'pairs_manifest.json').read_text())
    results = {}
    for pair in manifest:
        prefix = pair['prefix']
        real = load_rgb(pair_dir / f'{prefix}_real.png')
        imp = load_rgb(pair_dir / f'{prefix}_impostor.png')
        mask = load_rgb(pair_dir / f'{prefix}_mask.png')[:, :, 0] > 127
        if pair['presetId'] == 'crisp-morning' and pair['archetypeId'] in {'art-deco-parapet', 'beaux-arts'}:
            results[prefix] = analyze(real, imp, mask)
    data = {'analysis': 'translation dx/dy [-8,8] and independent X/Y scale sweep; 256px 1.0x Crisp Morning baseline captures when available', 'pairs': results}
    rendered = json.dumps(data, indent=2)
    if args.output:
        args.output.write_text(rendered + '\n')
    print(rendered)


if __name__ == '__main__':
    main()
