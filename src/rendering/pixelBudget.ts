export const MAX_RENDER_PIXEL_BUDGET = 2_500_000;

/** Limits drawing-buffer resolution by both a DPR ceiling and a physical pixel budget. */
export function capPixelRatioToBudget(
  width: number,
  height: number,
  requestedMax: number,
  pixelBudget = MAX_RENDER_PIXEL_BUDGET,
): number {
  const safeWidth = Math.max(1, Number.isFinite(width) ? width : 1);
  const safeHeight = Math.max(1, Number.isFinite(height) ? height : 1);
  const safeMax = Math.max(0.5, Number.isFinite(requestedMax) ? requestedMax : 1);
  const safeBudget = Math.max(1, Number.isFinite(pixelBudget) ? pixelBudget : MAX_RENDER_PIXEL_BUDGET);
  return Math.min(safeMax, Math.sqrt(safeBudget / (safeWidth * safeHeight)));
}
