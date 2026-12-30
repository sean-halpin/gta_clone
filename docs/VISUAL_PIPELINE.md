# Visual Calibration, 3D LUT Color Grading & Perceptual Audit Pipeline

Automated look-dev, color grading, and impostor-parity verification pipeline for `gta_clone`.

## Quick Commands

```bash
# Full Capture -> Score -> Threshold Gate (saves to output/visual-audit/latest/)
npm run audit:visual

# Run only the Python scorecard on existing captures
python3 scripts/visual_scorecard.py --input output/visual-audit/latest

# Optional: install NVIDIA FLIP & scipy for full reference-grade scoring & optimization
pip install -r scripts/requirements-visual.txt
```

## 1. Reference-Photo 3D LUT Fitting (`--fit-luts`)

1. Drop curated real-world NYC reference photos into:
   - `assets/reference-photos/crisp-morning/`
   - `assets/reference-photos/golden-hour/`
   - `assets/reference-photos/dusk-night/`
   - `assets/reference-photos/overcast-rainy/`
2. Run:
   ```bash
   python3 scripts/visual_autotune.py --fit-luts
   ```
   This fits bounded Lift/Gamma/Gain, S-curve contrast, and OKLab saturation curves matching the reference tonal distribution (protecting highlights and avoiding crushed blacks), writes `32×32×32` `.cube` files to `public/assets/luts/<preset>.cube`, and updates `src/config/timeOfDayGrading.json`.

When no `.cube` file exists for a preset, `ColorGradingPass` (`src/rendering/colorGrading.ts`) automatically falls back to its built-in parametric generator so the app runs cleanly with zero missing-asset errors.

## 2. Numerical Auto-Tuner (`--tune-impostors` / `--tune-lighting`)

Use fast derivative-free tuning for continuous scalar uniforms (never waste manual/LLM iterations guessing floats):

```bash
python3 scripts/visual_autotune.py --tune-impostors --max-evals 40
python3 scripts/visual_autotune.py --tune-lighting --max-evals 30
```

This drives `window.__applyVisualConfig(partialConfig)` over a single persistent Playwright Chromium (Metal) session and prints a Before-vs-After diff table.

## 3. When to Hand Off to a Vision-LLM Agent

- **Use auto-tuner** when scores are close and moving smoothly (`FLIP <= 0.10`, exposure within `±0.5 EV`, brightness/warmth drift only).
- **Escalate to structural shader/geometry edits** using `output/visual-audit/latest/visual-scorecard.json` and `output/visual-audit/latest/visual-dashboard.png` when:
  - Per-archetype perceptual error plateaus above `0.10`, or
  - `silhouetteMismatchPct > 2.0%` (tier/setback/crown geometry drift), or
  - `temporalFlipSpike > 0.12` / `partialLayerFrames > 0` (handoff/staging bug).

## CI Threshold Gates (`npm run audit:visual`)

| Category | Gate |
|---|---|
| Impostor Parity | `meanFlip <= 0.085` across `4 presets × 5 archetypes`, `silhouetteMismatchPct <= 2.0%` |
| Handoff Smoothness | `minCoveragePct >= 98%`, `partialLayerFrames === 0`, `temporalFlipSpike <= 0.12` |
| Look-Dev Sanity | Daytime 18% grey ball within `±0.35 EV` of mid-grey; clipped highlights `< 2.5%` |
| Performance Budget | `programs <= 50`, `drawCalls <= 110` |
