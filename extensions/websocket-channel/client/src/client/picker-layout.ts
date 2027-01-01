export const EFFORT_PICKER_MIN_WIDTH = 344;
export const EFFORT_PICKER_MAX_WIDTH = 600;

export function effortPickerWidth(contentWidth: number, chromeWidth: number, viewportWidth: number): number {
  const viewportLimit = Math.max(160, viewportWidth - 32);
  if (viewportWidth <= 640) return Math.min(EFFORT_PICKER_MIN_WIDTH, viewportLimit);
  const measured = Number.isFinite(contentWidth) && contentWidth > 0
    ? contentWidth + Math.max(0, chromeWidth)
    : 0;
  return Math.min(Math.max(EFFORT_PICKER_MIN_WIDTH, measured), EFFORT_PICKER_MAX_WIDTH, viewportLimit);
}
