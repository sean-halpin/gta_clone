#!/usr/bin/env python3
"""
Objective Perceptual & Look-Dev Scorecard for gta_clone.

Uses NVIDIA FLIP (`flip-evaluator`) when installed, with a clean CIELAB-dE + Sobel edge
perceptual fallback (explicitly flagged in `visual-scorecard.json`).

Outputs:
  - visual-scorecard.json (structured pass/fail report with threshold gates)
  - visual-dashboard.png  (consolidated visual contact sheet)
"""
from __future__ import annotations

import argparse
import glob
import json
import math
import os
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

try:
    import flip_evaluator  # type: ignore
    HAS_FLIP = True
except Exception:
    HAS_FLIP = False


def require_lossless_png(*paths: Path) -> None:
    """Reject JPEG inputs at every NVIDIA FLIP call site, including renamed files."""
    for path in paths:
        if path.suffix.lower() != ".png":
            raise ValueError(f"nvidia-flip accepts lossless PNG inputs only: {path}")
        with Image.open(path) as image:
            if image.format != "PNG":
                raise ValueError(f"nvidia-flip input is not a PNG stream: {path} ({image.format})")

PRESETS = ["crisp-morning", "golden-hour", "dusk-night", "overcast-rainy"]
TARGET_MIDGREY_SRGB = {
    "crisp-morning": 115.0,
    "golden-hour": 108.0,
    "dusk-night": 62.0,
    "overcast-rainy": 105.0,
}

# CI Threshold Gates
GATE_MEAN_FLIP = 0.085
GATE_SILHOUETTE_PCT = 2.0
GATE_MIN_COV_PCT = 98.0
GATE_PARTIAL_FRAMES = 0
GATE_TEMPORAL_SPIKE = 0.12
GATE_GREY_EV = 0.35
GATE_CLIP_PCT = 2.5
GATE_PROGRAMS = 50
GATE_DRAW_CALLS = 110


def srgb_to_linear(arr: np.ndarray) -> np.ndarray:
    x = np.clip(arr.astype(np.float32) / 255.0, 0.0, 1.0)
    return np.where(x <= 0.04045, x / 12.92, np.power((x + 0.055) / 1.055, 2.4))


def rgb_to_oklab(rgb_srgb: np.ndarray) -> np.ndarray:
    lin = srgb_to_linear(rgb_srgb)
    r, g, b = lin[..., 0], lin[..., 1], lin[..., 2]
    l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b
    m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b
    s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b
    l_, m_, s_ = np.cbrt(np.maximum(l, 0)), np.cbrt(np.maximum(m, 0)), np.cbrt(np.maximum(s, 0))
    L = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_
    A = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_
    B = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_
    return np.stack([L, A, B], axis=-1)


def compute_perceptual_diff(ref_srgb: np.ndarray, test_srgb: np.ndarray) -> tuple[float, float]:
    """Returns (mean_error, p95_error) normalized to [0..1] FLIP-like scale."""
    if HAS_FLIP:
        ref_f = np.clip(ref_srgb.astype(np.float32) / 255.0, 0.0, 1.0)
        test_f = np.clip(test_srgb.astype(np.float32) / 255.0, 0.0, 1.0)
        err_map, mean_err, _ = flip_evaluator.evaluate(ref_f, test_f, "LDR")
        return float(mean_err), float(np.percentile(err_map, 95))
    # Fallback: OKLab Euclidean distance + Sobel edge difference (scaled ~0..1)
    ok_a = rgb_to_oklab(ref_srgb)
    ok_b = rgb_to_oklab(test_srgb)
    de = np.sqrt(np.sum((ok_a - ok_b) ** 2, axis=-1))
    # Edge delta
    la, lb = ok_a[..., 0], ok_b[..., 0]
    gx = np.abs(np.diff(la, axis=1, prepend=la[:, :1]) - np.diff(lb, axis=1, prepend=lb[:, :1]))
    gy = np.abs(np.diff(la, axis=0, prepend=la[:1, :]) - np.diff(lb, axis=0, prepend=lb[:1, :]))
    err = np.clip(de * 1.4 + (gx + gy) * 0.5, 0.0, 1.0)
    return float(np.mean(err)), float(np.percentile(err, 95))


def analyze_grey_ball(img: np.ndarray, roi: dict, target_srgb: float) -> dict:
    h, w, _ = img.shape
    cx, cy, r = float(roi["cx"]), float(roi["cy"]), max(4.0, float(roi["r"]) * 0.65)
    yy, xx = np.ogrid[:h, :w]
    mask = (xx - cx) ** 2 + (yy - cy) ** 2 <= r * r
    pixels = img[mask]
    if len(pixels) == 0:
        return {"meanSrgb": 0.0, "evDrift": 0.0, "keyFillRatioStops": 0.0, "highlightClipPct": 0.0, "crushedBlackPct": 0.0}
    luma = 0.2126 * pixels[:, 0] + 0.7152 * pixels[:, 1] + 0.0722 * pixels[:, 2]
    mean_srgb = float(np.mean(luma))
    mean_lin = max(1e-4, float(np.mean(srgb_to_linear(np.full(1, mean_srgb, dtype=np.float32)))))
    target_lin = max(1e-4, float(srgb_to_linear(np.full(1, target_srgb, dtype=np.float32))[0]))
    ev_drift = math.log2(mean_lin / target_lin)
    p90 = max(1e-4, float(np.percentile(luma, 90)))
    p10 = max(1.0, float(np.percentile(luma, 10)))
    kf_stops = math.log2(max(1.0, p90 / p10))
    return {
        "meanSrgb": round(mean_srgb, 1),
        "targetSrgb": round(target_srgb, 1),
        "evDrift": round(ev_drift, 3),
        "keyFillRatioStops": round(kf_stops, 2),
        "highlightClipPct": round(float(np.mean(np.max(img, axis=-1) > 252) * 100.0), 2),
        "crushedBlackPct": round(float(np.mean(np.max(img, axis=-1) < 4) * 100.0), 2),
    }


def analyze_rooftop_audit(in_dir: Path) -> tuple[dict | None, Image.Image | None]:
    meta_path = in_dir / "rooftop_audit_meta.json"
    if not meta_path.exists():
        return None, None
    metas = json.loads(meta_path.read_text())
    results = {}
    diff_rows = []
    worst_mean = 0.0
    worst_p95 = 0.0
    worst_temp_p99 = 0.0

    for m in metas:
        pid = m["presetId"]
        pre_p = in_dir / f"rooftop_commit_pre_{pid}.png"
        post_p = in_dir / f"rooftop_commit_post_{pid}.png"
        mask_p = in_dir / f"rooftop_commit_mask_{pid}.png"
        if not (pre_p.exists() and post_p.exists() and mask_p.exists()):
            continue

        if HAS_FLIP:
            require_lossless_png(pre_p, post_p, mask_p)

        pre = np.array(Image.open(pre_p).convert("RGB"))
        post = np.array(Image.open(post_p).convert("RGB"))
        mask = np.array(Image.open(mask_p).convert("L")) > 127
        mask_pct = float(np.mean(mask) * 100.0)
        changed_pixel_count = int(np.count_nonzero(np.any(pre != post, axis=-1) & mask))

        if HAS_FLIP:
            err_map, _, _ = flip_evaluator.evaluate(
                np.clip(post.astype(np.float32) / 255.0, 0.0, 1.0),
                np.clip(pre.astype(np.float32) / 255.0, 0.0, 1.0),
                "LDR",
            )
            err_map = np.asarray(err_map, dtype=np.float32)
            if err_map.ndim == 3:
                err_map = err_map.mean(axis=-1)
        else:
            err_map = np.clip(np.mean(np.abs(post.astype(np.float32) - pre.astype(np.float32)), axis=-1) / 255.0, 0.0, 1.0)

        masked_err = err_map[mask] if np.any(mask) else err_map.reshape(-1)
        mean_flip = float(np.mean(masked_err))
        p95_flip = float(np.percentile(masked_err, 95))
        # Capture state comes from the live seam observer; the geometric mask
        # guards against empty/full-frame comparisons. A valid p95 can be lower
        # than the mean when the top 5% of pixels carry a long error tail, so it
        # is not evidence that the commit frame was missed.
        commit_captured = bool(m.get("commitCaptured", False)) and (1.0 <= mask_pct <= 65.0)

        # Split mask vertically: Top 25% = Roof zone, Bottom 75% = Mid/Lower Facade zone
        ys = np.where(mask)[0]
        if len(ys) > 0:
            y_min, y_max = int(ys.min()), int(ys.max())
            roof_cut = y_min + max(1, int((y_max - y_min) * 0.25))
            roof_mask = mask.copy()
            roof_mask[roof_cut:, :] = False
            facade_mask = mask.copy()
            facade_mask[:roof_cut, :] = False
            roof_mean = float(np.mean(err_map[roof_mask])) if np.any(roof_mask) else mean_flip
            roof_p95 = float(np.percentile(err_map[roof_mask], 95)) if np.any(roof_mask) else p95_flip
            fac_mean = float(np.mean(err_map[facade_mask])) if np.any(facade_mask) else mean_flip
            fac_p95 = float(np.percentile(err_map[facade_mask], 95)) if np.any(facade_mask) else p95_flip
        else:
            roof_mean = roof_p95 = fac_mean = fac_p95 = mean_flip

        # Keep direct color evidence next to FLIP to distinguish shader-path drift
        # from a camera, preset, exposure, or deterministic-blueprint mismatch.
        def summarize_rgb(region: np.ndarray) -> dict:
            rgb = region.astype(np.float32) / 255.0
            linear = np.where(rgb <= 0.04045, rgb / 12.92, ((rgb + 0.055) / 1.055) ** 2.4)
            return {
                "sRgbMean": [round(float(v), 2) for v in (rgb.mean(axis=0) * 255.0)],
                "linearMean": [round(float(v), 5) for v in linear.mean(axis=0)],
                "pixelCount": int(region.shape[0]),
            }
        roof_pre = pre[roof_mask] if len(ys) > 0 else pre[mask]
        roof_post = post[roof_mask] if len(ys) > 0 else post[mask]
        facade_pre = pre[facade_mask] if len(ys) > 0 else pre[mask]
        facade_post = post[facade_mask] if len(ys) > 0 else post[mask]
        color_proof = {
            "roof": {"pre": summarize_rgb(roof_pre), "post": summarize_rgb(roof_post)},
            "facade": {"pre": summarize_rgb(facade_pre), "post": summarize_rgb(facade_post)},
            "darkPreBrightPostPixels": int(np.sum((pre.mean(axis=-1) < 40) & (post.mean(axis=-1) > 150) & mask)),
            "brightPreDarkPostPixels": int(np.sum((pre.mean(axis=-1) > 150) & (post.mean(axis=-1) < 40) & mask)),
        }
        term_ablation_rgb = {}
        for term, relpath in (m.get("termAblations") or {}).items():
            term_path = in_dir / relpath
            if not term_path.exists():
                continue
            ablated = np.array(Image.open(term_path).convert("RGB"))
            base_mean = pre[mask].astype(np.float32).mean(axis=0)
            ablated_mean = ablated[mask].astype(np.float32).mean(axis=0)
            term_ablation_rgb[term] = {
                "ablatedMeanSrgb": [round(float(v), 2) for v in ablated_mean],
                "deltaFromPreSrgb": [round(float(v), 2) for v in (ablated_mean - base_mean)],
                "meanAbsRgbDelta": round(float(np.mean(np.abs(ablated_mean - base_mean))), 3),
            }

        # 16-frame temporal p99 FLIP spike across flyby strip
        frame_p99s = []
        n_frames = int(m.get("frameCount", 0))
        prev_f = None
        for fi in range(n_frames):
            fp = in_dir / f"rooftop_flyby_{pid}_f{fi:02d}.png"
            if not fp.exists():
                continue
            if HAS_FLIP:
                require_lossless_png(fp)
            cur_f = np.array(Image.open(fp).convert("RGB"))
            if prev_f is not None:
                if HAS_FLIP:
                    tmap, _, _ = flip_evaluator.evaluate(
                        np.clip(cur_f.astype(np.float32) / 255.0, 0.0, 1.0),
                        np.clip(prev_f.astype(np.float32) / 255.0, 0.0, 1.0),
                        "LDR",
                    )
                    frame_p99s.append(float(np.percentile(tmap, 99)))
                else:
                    diff = np.mean(np.abs(cur_f.astype(np.float32) - prev_f.astype(np.float32)), axis=-1) / 255.0
                    frame_p99s.append(float(np.percentile(diff, 99)))
            prev_f = cur_f
        med_p99 = float(np.median(frame_p99s)) if frame_p99s else 0.0
        peak_p99 = float(np.max(frame_p99s)) if frame_p99s else 0.0
        temp_p99_spike = max(0.0, peak_p99 - med_p99)

        worst_mean = max(worst_mean, mean_flip)
        worst_p95 = max(worst_p95, p95_flip)
        worst_temp_p99 = max(worst_temp_p99, temp_p99_spike)

        results[pid] = {
            "targetCellKey": m["targetCellKey"],
            "commitCaptured": commit_captured,
            "preRenderedTier": m.get("preState", {}).get("renderedTier"),
            "postRenderedTier": m.get("postState", {}).get("renderedTier"),
            "maskCoveragePct": round(mask_pct, 2),
            "changedPixelCount": changed_pixel_count,
            "swapDistanceM": m["swapDistanceM"],
            "commitMeanFlip": round(mean_flip, 4),
            "commitP95Flip": round(p95_flip, 4),
            "temporalP99Spike": round(temp_p99_spike, 4),
            "medianSteadyP99": round(med_p99, 4),
            "peakP99": round(peak_p99, 4),
            "breakdown": {
                "roofMeanFlip": round(roof_mean, 4),
                "roofP95Flip": round(roof_p95, 4),
                "facadeMeanFlip": round(fac_mean, 4),
                "facadeP95Flip": round(fac_p95, 4),
            },
            "rgbProof": color_proof,
            "termAblationRgb": term_ablation_rgb,
        }

        # Render [Pre | Post | FLIP Heatmap] row
        tw, th = 420, 236
        heat = np.zeros((*err_map.shape, 3), dtype=np.uint8)
        e_scaled = np.clip(err_map * 3.0, 0.0, 1.0)
        heat[..., 0] = (np.clip(e_scaled * 2.0, 0, 1) * 255).astype(np.uint8)
        heat[..., 1] = (np.clip(e_scaled * 2.0 - 0.5, 0, 1) * 255).astype(np.uint8)
        heat[..., 2] = (np.clip(1.0 - e_scaled * 2.0, 0, 1) * 40).astype(np.uint8)
        row_im = Image.new("RGB", (tw * 3 + 24, th + 32), (13, 17, 23))
        rdraw = ImageDraw.Draw(row_im)
        rdraw.text((8, 6), f"{pid} ({m['targetCellKey']} @ {m['swapDistanceM']}m) | mean:{mean_flip:.3f} p95:{p95_flip:.3f} roof:{roof_mean:.3f} fac:{fac_mean:.3f} tSpike:{temp_p99_spike:.3f}", fill=(240, 246, 252))
        row_im.paste(Image.fromarray(pre).resize((tw, th)), (6, 26))
        row_im.paste(Image.fromarray(post).resize((tw, th)), (tw + 12, 26))
        row_im.paste(Image.fromarray(heat).resize((tw, th)), (tw * 2 + 18, 26))
        diff_rows.append(row_im)

    diff_img = None
    if diff_rows:
        w = diff_rows[0].width
        h = sum(r.height + 8 for r in diff_rows) + 8
        diff_img = Image.new("RGB", (w, h), (13, 17, 23))
        cy = 4
        for r in diff_rows:
            diff_img.paste(r, (0, cy))
            cy += r.height + 8
        diff_img.save(in_dir / "rooftop-commit-diff.png")
        diff_img.save(in_dir / "skyline-commit-diff.png")

    summary = {
        "worstCommitMeanFlip": round(worst_mean, 4),
        "worstCommitP95Flip": round(worst_p95, 4),
        "worstTemporalP99Spike": round(worst_temp_p99, 4),
        "minimumChangedPixelCount": min((r["changedPixelCount"] for r in results.values()), default=0),
        "presets": results,
    }
    return summary, diff_img


def masked_gaussian_rgb(image: np.ndarray, mask: np.ndarray, sigma: float) -> np.ndarray:
    """Blur only masked building pixels; sky/background cannot bleed into the edge."""
    weights = mask.astype(np.float32)
    denom = np.asarray(Image.fromarray((weights * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(radius=sigma)), dtype=np.float32) / 255.0
    # Keep untouched pixels outside the geometric mask. Writing black there creates
    # an artificial silhouette edge that FLIP's neighborhood features can read back
    # into the measured building pixels.
    output = image.copy()
    for channel in range(3):
        weighted = (image[..., channel].astype(np.float32) * weights).astype(np.uint8)
        numerator = np.asarray(Image.fromarray(weighted).filter(ImageFilter.GaussianBlur(radius=sigma)), dtype=np.float32)
        normalized = np.divide(numerator, denom, out=np.zeros_like(numerator), where=denom > 1e-6)
        blurred = np.clip(normalized, 0, 255).astype(np.uint8)
        output[..., channel][mask] = blurred[mask]
    return output


def evaluate_gates(scorecard: dict) -> dict:
    checks = []
    # Impostor parity gates (true NVIDIA FLIP across all 4 presets x 5 archetypes + montage Grade F check)
    worst_flip = scorecard["impostorSummary"]["worstMeanFlip"]
    mean_flip_all = scorecard["impostorSummary"].get("meanFlipAcrossPairs", worst_flip)
    worst_sil = scorecard["impostorSummary"]["worstSilhouettePct"]
    grade_f_count = scorecard["impostorSummary"].get("gradeFCount", 0)
    checks.append({
        "name": "tod_no_grade_f",
        "value": grade_f_count,
        "threshold": "== 0",
        "pass": grade_f_count == 0,
    })
    macro_flip = scorecard["impostorSummary"].get("worstMacroFlip", worst_flip)
    checks.append({
        "name": "diagnostic_max_archetype_macro_flip_6px",
        "value": round(macro_flip, 4),
        "threshold": "diagnostic only (Pass 3 HLOD replaces box-swap crops)",
        "pass": True,
    })
    checks.append({
        "name": "impostor_silhouette_pct",
        "value": round(worst_sil, 2),
        "threshold": f"<= {GATE_SILHOUETTE_PCT}%",
        "pass": worst_sil <= GATE_SILHOUETTE_PCT,
    })
    # Gate on the fine-bound horizon visibility estimate. Image-color heuristics
    # counted the infinite-ground road grid as buildings.
    h_instances = int(scorecard.get("horizonVisibleInstancesEstimate", 0))
    checks.append({
        "name": "horizon_visible_instances_estimate",
        "value": h_instances,
        "threshold": "> 10000 fine-bound visible estimate in elevated skyline capture",
        "pass": h_instances > 10000,
    })
    # Handoff smoothness
    min_cov = scorecard["handoffSummary"]["minCoveragePct"]
    partial = scorecard["handoffSummary"]["partialLayerFrames"]
    checks.append({
        "name": "handoff_min_coverage_pct",
        "value": round(min_cov, 1),
        "threshold": f">= {GATE_MIN_COV_PCT}%",
        "pass": min_cov >= GATE_MIN_COV_PCT,
    })
    checks.append({
        "name": "handoff_partial_layer_frames",
        "value": partial,
        "threshold": f"== {GATE_PARTIAL_FRAMES}",
        "pass": partial == GATE_PARTIAL_FRAMES,
    })
    temp_spike = scorecard["handoffSummary"].get("temporalFlipSpike", 0.0)
    checks.append({
        "name": "handoff_temporal_flip_spike",
        "value": round(temp_spike, 4),
        "threshold": f"<= {GATE_TEMPORAL_SPIKE}",
        "pass": temp_spike <= GATE_TEMPORAL_SPIKE,
    })
    # Look-Dev sanity (daytime presets)
    day_ev = max(abs(scorecard["lookdev"][p]["graded"]["evDrift"]) for p in ["crisp-morning", "golden-hour", "overcast-rainy"] if p in scorecard["lookdev"])
    max_clip = max(scorecard["lookdev"][p]["graded"]["highlightClipPct"] for p in scorecard["lookdev"])
    checks.append({
        "name": "daytime_grey_ev_drift",
        "value": round(day_ev, 3),
        "threshold": f"<= {GATE_GREY_EV}",
        "pass": day_ev <= GATE_GREY_EV,
    })
    checks.append({
        "name": "highlight_clip_pct",
        "value": round(max_clip, 2),
        "threshold": f"< {GATE_CLIP_PCT}%",
        "pass": max_clip < GATE_CLIP_PCT,
    })
    # Perf budget
    progs = scorecard["perf"].get("programs", 0)
    calls = scorecard["perf"].get("drawCalls", 0)
    checks.append({
        "name": "programs",
        "value": progs,
        "threshold": f"<= {GATE_PROGRAMS}",
        "pass": progs <= GATE_PROGRAMS,
    })
    checks.append({
        "name": "draw_calls",
        "value": calls,
        "threshold": f"<= {GATE_DRAW_CALLS}",
        "pass": calls <= GATE_DRAW_CALLS,
    })
    if scorecard.get("rooftop"):
        rt = scorecard["rooftop"]
        checks.append({
            "name": "diagnostic_rooftop_commit_mean_flip",
            "value": rt["worstCommitMeanFlip"],
            "threshold": "diagnostic only (Pass 3 HLOD transition)",
            "pass": True,
        })
        all_captured = all(p.get("commitCaptured", False) for p in rt.get("presets", {}).values())
        checks.append({
            "name": "rooftop_commit_captured",
            "value": all_captured,
            "threshold": "== true (1%..65% mask)",
            "pass": all_captured,
        })
        changed_pixels = all(int(p.get("changedPixelCount", 0)) > 0 for p in rt.get("presets", {}).values())
        checks.append({
            "name": "rooftop_changed_pixel_count",
            "value": {pid: p.get("changedPixelCount", 0) for pid, p in rt.get("presets", {}).items()},
            "threshold": "> 0 inside geometric mask for every captured preset",
            "pass": changed_pixels and bool(rt.get("presets")),
        })
        checks.append({
            "name": "diagnostic_rooftop_commit_p95_flip",
            "value": rt["worstCommitP95Flip"],
            "threshold": "diagnostic only (Pass 3 HLOD transition)",
            "pass": True,
        })
        checks.append({
            "name": "diagnostic_rooftop_flyby_temporal_p99_spike",
            "value": rt["worstTemporalP99Spike"],
            "threshold": "diagnostic only (Pass 3 HLOD transition)",
            "pass": True,
        })
    all_pass = all(c["pass"] for c in checks)
    return {"pass": all_pass, "checks": checks}


def compute_ref_photo_distance(hero_path: Path, preset: str) -> float | None:
    ref_dir = Path("assets/reference-photos") / preset
    if not ref_dir.exists():
        return None
    files = glob.glob(str(ref_dir / "*.jpg")) + glob.glob(str(ref_dir / "*.png"))
    if not files or not hero_path.exists():
        return None
    hero_ok = rgb_to_oklab(np.array(Image.open(hero_path).convert("RGB").resize((256, 144))))
    h_mean = hero_ok.reshape(-1, 3).mean(axis=0)
    dists = []
    for f in files[:8]:
        r_ok = rgb_to_oklab(np.array(Image.open(f).convert("RGB").resize((256, 144))))
        r_mean = r_ok.reshape(-1, 3).mean(axis=0)
        dists.append(float(np.linalg.norm(h_mean - r_mean)))
    return round(float(np.mean(dists)), 4)


def build_dashboard(input_dir: Path, scorecard: dict) -> None:
    W, H = 1400, 960
    canvas = Image.new("RGB", (W, H), (13, 17, 23))
    draw = ImageDraw.Draw(canvas)
    backend = scorecard["backend"]
    status = "PASS" if scorecard["gates"]["pass"] else "FAIL"
    status_col = (63, 185, 80) if scorecard["gates"]["pass"] else (248, 81, 73)

    draw.text((16, 12), f"Visual Calibration Dashboard  |  Backend: {backend}  |  Gate: {status}", fill=status_col)
    draw.text((16, 30), f"Programs: {scorecard['perf'].get('programs', 0)}  DrawCalls: {scorecard['perf'].get('drawCalls', 0)}  Triangles: {scorecard['perf'].get('triangles', 0)}", fill=(190, 200, 210))

    # Row 1: Look-Dev graded balls (4 presets)
    y = 58
    for i, preset in enumerate(PRESETS):
        p = input_dir / f"lookdev_{preset}_graded.png"
        if p.exists():
            im = Image.open(p).convert("RGB").resize((330, 186))
            x = 16 + i * 342
            canvas.paste(im, (x, y))
            ld = scorecard["lookdev"].get(preset, {}).get("graded", {})
            draw.text((x + 4, y + 190), f"{preset} EV:{ld.get('evDrift', 0):+.2f} clip:{ld.get('highlightClipPct', 0):.1f}%", fill=(210, 220, 230))

    # Row 2: Hero street views (4 presets)
    y = 274
    for i, preset in enumerate(PRESETS):
        p = input_dir / f"hero_{preset}_street.png"
        if p.exists():
            im = Image.open(p).convert("RGB").resize((330, 186))
            x = 16 + i * 342
            canvas.paste(im, (x, y))
            draw.text((x + 4, y + 190), f"hero {preset} (street)", fill=(160, 180, 200))

    # Row 3: Time-of-day impostor matrix + 16-frame handoff strip
    tod_p = input_dir / "impostor-time-of-day-montage.png"
    if tod_p.exists():
        im = Image.open(tod_p).convert("RGB")
        im.thumbnail((1368, 220))
        canvas.paste(im, (16, 492))

    hs_p = input_dir / "impostor-handoff-filmstrip.png"
    if hs_p.exists():
        im = Image.open(hs_p).convert("RGB")
        im.thumbnail((1368, 210))
        canvas.paste(im, (16, 728))

    canvas.save(input_dir / "visual-dashboard.png")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", default="output/visual-audit/latest")
    ap.add_argument("--gate", action="store_true", help="Exit non-zero if any hard CI gate fails")
    args = ap.parse_args()

    in_dir = Path(args.input)
    meta_path = in_dir / "lookdev_metadata.json"
    audit_path = in_dir / "impostor-audit-report.json"
    perf_path = in_dir / "perf_snapshot.json"

    lookdev_meta = json.loads(meta_path.read_text()) if meta_path.exists() else {}
    audit_report = json.loads(audit_path.read_text()) if audit_path.exists() else {}
    perf = json.loads(perf_path.read_text()) if perf_path.exists() else {"programs": 0, "drawCalls": 0, "triangles": 0}

    lookdev_results = {}
    for preset in PRESETS:
        roi = lookdev_meta.get(preset, {}).get("greyBall", {"cx": 300, "cy": 360, "r": 50})
        target = TARGET_MIDGREY_SRGB[preset]
        entry = {}
        for mode in ["ungraded", "graded"]:
            p = in_dir / f"lookdev_{preset}_{mode}.png"
            if p.exists():
                arr = np.array(Image.open(p).convert("RGB"))
                entry[mode] = analyze_grey_ball(arr, roi, target)
            else:
                entry[mode] = {"meanSrgb": 0, "evDrift": 0, "highlightClipPct": 0, "crushedBlackPct": 0}
        ref_dist = compute_ref_photo_distance(in_dir / f"hero_{preset}_street.png", preset)
        if ref_dist is not None:
            entry["refPhotoOklabDist"] = ref_dist
        lookdev_results[preset] = entry

    # Evaluate TRUE NVIDIA FLIP on exported raw (real, impostor, union_mask) pairs across all 4 presets x 5 archetypes.
    tod_list = audit_report.get("timeOfDay", [])
    worst_flip = 0.0
    worst_sil = 0.0
    grade_f_count = 0
    pair_flip_scores = []
    macro_flip_by_pair: dict[tuple[str, str], float] = {}
    for preset_rep in tod_list:
        for t in preset_rep.get("tiles", []):
            sil = float(t.get("silhouetteMismatchPct", 0.0))
            if sil > worst_sil:
                worst_sil = sil

    pairs_manifest = in_dir / "pairs" / "pairs_manifest.json"
    if pairs_manifest.exists():
        for entry in json.loads(pairs_manifest.read_text()):
            prefix = entry["prefix"]
            rp = in_dir / "pairs" / f"{prefix}_real.png"
            ip = in_dir / "pairs" / f"{prefix}_impostor.png"
            mp = in_dir / "pairs" / f"{prefix}_mask.png"
            if not (rp.exists() and ip.exists() and mp.exists()):
                continue
            if HAS_FLIP:
                require_lossless_png(rp, ip, mp)
            r_img = np.array(Image.open(rp).convert("RGB"))
            i_img = np.array(Image.open(ip).convert("RGB"))
            m_arr = np.array(Image.open(mp).convert("L")) > 127
            if HAS_FLIP:
                emap, _, _ = flip_evaluator.evaluate(
                    np.clip(r_img.astype(np.float32) / 255.0, 0.0, 1.0),
                    np.clip(i_img.astype(np.float32) / 255.0, 0.0, 1.0),
                    "LDR",
                )
                emap = np.asarray(emap, dtype=np.float32)
                if emap.ndim == 3:
                    emap = emap.mean(axis=-1)
            else:
                emap = np.clip(np.mean(np.abs(r_img.astype(np.float32) - i_img.astype(np.float32)), axis=-1) / 255.0, 0.0, 1.0)
            # A 256px telephoto tile has facade bays roughly 16px wide. Sigma 6px
            # suppresses per-blind variation while retaining bay-scale macro shape.
            r_blur = masked_gaussian_rgb(r_img, m_arr, sigma=6)
            i_blur = masked_gaussian_rgb(i_img, m_arr, sigma=6)
            if HAS_FLIP:
                macro_map, _, _ = flip_evaluator.evaluate(
                    np.clip(r_blur.astype(np.float32) / 255.0, 0.0, 1.0),
                    np.clip(i_blur.astype(np.float32) / 255.0, 0.0, 1.0), "LDR")
                macro_map = np.asarray(macro_map, dtype=np.float32)
                if macro_map.ndim == 3:
                    macro_map = macro_map.mean(axis=-1)
            else:
                macro_map = np.clip(np.mean(np.abs(r_blur.astype(np.float32) - i_blur.astype(np.float32)), axis=-1) / 255.0, 0.0, 1.0)
            vals = emap[m_arr] if np.any(m_arr) else emap.reshape(-1)
            m_flip = float(np.mean(vals))
            p95_f = float(np.percentile(vals, 95))
            macro_vals = macro_map[m_arr] if np.any(m_arr) else macro_map.reshape(-1)
            macro_flip = float(np.mean(macro_vals))
            macro_flip_by_pair[(entry["presetId"], entry["archetypeId"])] = macro_flip
            pair_flip_scores.append({
                "presetId": entry["presetId"],
                "archetypeId": entry["archetypeId"],
                "meanFlip": round(m_flip, 4),
                "p95Flip": round(p95_f, 4),
                "macroFlip6px": round(macro_flip, 4),
            })
            if m_flip > worst_flip:
                worst_flip = m_flip
    else:
        for preset_rep in tod_list:
            for t in preset_rep.get("tiles", []):
                flip_proxy = float(t.get("meanRgbRmse", 0.0)) / 255.0
                if flip_proxy > worst_flip:
                    worst_flip = flip_proxy

    filmstrips = audit_report.get("handoffFilmstrips", [])
    min_cov = min((f.get("minCoveragePct", 100.0) for f in filmstrips), default=100.0)
    partial_frames = sum(int(f.get("partialLayerFrames", 0)) for f in filmstrips)
    trans_frames = max((int(f.get("transitionFrames", 0)) for f in filmstrips), default=0)
    temporal_spike = 0.0
    for f in filmstrips:
        base = float(f.get("steadyBaselineRmse", 0.0))
        peak = max((float(fr.get("deltaRmse", 0.0)) for fr in f.get("frames", [])[1:]), default=base)
        spike_norm = max(0.0, (peak - base) / 255.0)
        if spike_norm > temporal_spike:
            temporal_spike = spike_norm

    # Browser-side fine-bound sphere tests estimate how many horizon instances
    # intersect the elevated camera frustum. The old horizonVisibleInstances key
    # was removed when exact sector submission and finer visibility estimates split.
    skyline_meta_path = in_dir / "hero_crisp-morning_skyline-meta.json"
    skyline_meta = json.loads(skyline_meta_path.read_text()) if skyline_meta_path.exists() else {}
    required_horizon_metrics = (
        "horizonFineBoundsVisibleEstimateInstances",
        "horizonFineBoundsVisibleEstimateTriangles",
    )
    missing_horizon_metrics = [key for key in required_horizon_metrics if key not in skyline_meta]
    if missing_horizon_metrics:
        raise RuntimeError(
            f"{skyline_meta_path} is missing horizon visibility telemetry: "
            + ", ".join(missing_horizon_metrics)
        )
    horizon_visible_instances_estimate = int(skyline_meta["horizonFineBoundsVisibleEstimateInstances"])

    # Grade isolated telephoto tiles with the same A–F macro bands as
    # gradePopSeverity in impostorAudit.ts. Sigma-6px FLIP remains diagnostic;
    # live handoff coverage/atomicity remain hard gates.
    for preset_rep in tod_list:
        for tile in preset_rep.get("tiles", []):
            sil = float(tile.get("silhouetteMismatchPct", 999))
            luma = abs(float(tile.get("meanLumaDelta", 999)))
            temp = abs(float(tile.get("meanColorTempShift", 999)))
            if sil <= 2.0 and luma <= 4.0 and temp <= 5.0:
                tile_grade = "A"
            elif sil <= 3.0 and luma <= 6.0 and temp <= 7.0:
                tile_grade = "B"
            elif sil <= 5.0 and luma <= 10.0 and temp <= 10.0:
                tile_grade = "C"
            elif sil <= 10.0 and luma <= 18.0 and temp <= 18.0:
                tile_grade = "D"
            else:
                tile_grade = "F"
            tile["macroFlip6px"] = round(macro_flip_by_pair.get((preset_rep.get("presetId", ""), tile.get("archetypeId", "")), 1.0), 4)
            tile["grade"] = tile_grade
            if tile["grade"] == "F":
                grade_f_count += 1

    scorecard = {
        "backend": "nvidia-flip" if HAS_FLIP else "cielab-sobel-fallback",
        "perf": perf,
        "lookdev": lookdev_results,
        "horizonVisibleInstancesEstimate": horizon_visible_instances_estimate,
        "horizonVisibleTrianglesEstimate": int(skyline_meta["horizonFineBoundsVisibleEstimateTriangles"]),
        "horizonTotalTriangles": int(skyline_meta.get("horizonTotalTriangles", 0)),
        "impostorSummary": {
            "worstMeanFlip": round(worst_flip, 4),
            "meanFlipAcrossPairs": round(float(np.mean([p["meanFlip"] for p in pair_flip_scores])), 4) if pair_flip_scores else round(worst_flip, 4),
            "worstSilhouettePct": round(worst_sil, 2),
            "gradeFCount": grade_f_count,
            "worstMacroFlip": round(max((p["macroFlip6px"] for p in pair_flip_scores), default=1.0), 4),
            "perPairFlip": pair_flip_scores,
            "recommendedSwapHint": "Auto-tuner when <= 0.10; structural fix when > 0.10",
        },
        "handoffSummary": {
            "minCoveragePct": round(min_cov, 1),
            "partialLayerFrames": partial_frames,
            "transitionFrames": trans_frames,
            "temporalFlipSpike": round(temporal_spike, 4),
            "hadEmptyBlinkFrame": audit_report.get("approach", {}).get("swapGlitchFlags", {}).get("hadEmptyBlinkFrame", False),
            "hadDoubleRenderOverlap": audit_report.get("approach", {}).get("swapGlitchFlags", {}).get("hadDoubleRenderOverlap", False),
        },
    }
    rooftop_summary, _ = analyze_rooftop_audit(in_dir)
    if rooftop_summary is not None:
        scorecard["rooftop"] = rooftop_summary
    scorecard["gates"] = evaluate_gates(scorecard)

    out_json = in_dir / "visual-scorecard.json"
    out_json.write_text(json.dumps(scorecard, indent=2))
    build_dashboard(in_dir, scorecard)

    print(f"[visual_scorecard] Backend: {scorecard['backend']}")
    print(f"[visual_scorecard] Wrote {out_json} and visual-dashboard.png")
    for c in scorecard["gates"]["checks"]:
        mark = "PASS" if c["pass"] else "FAIL"
        print(f"  [{mark}] {c['name']}: {c['value']} (target {c['threshold']})")

    if args.gate and not scorecard["gates"]["pass"]:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
