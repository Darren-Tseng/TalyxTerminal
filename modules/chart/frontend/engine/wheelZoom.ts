/* The mouse wheel's zoom: the factor the chart's visible range is scaled by for one wheel event, the setting that
   scales it, and the visible range the zoom lands on. Pure, so the wheel's speed and its anchoring are testable without
   an engine. */
import { DEFAULT_CHART_SETTINGS, MAX_WHEEL_ZOOM, MIN_WHEEL_ZOOM } from "../wire";

/** A wheel event's notches as the engine's time-scale amount: a line delta mode counts more per unit. */
const LINE_DELTA = 0.05;
const PIXEL_DELTA = 0.0015;

/** The wheel's zoom speed as Chart uses it: the setting bounded to its declared range (0.1 to 3.0, 0.7 when absent). */
export function clampWheelZoom(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_CHART_SETTINGS.wheelZoom;
  return Math.min(MAX_WHEEL_ZOOM, Math.max(MIN_WHEEL_ZOOM, value));
}

/** The factor the visible range scales by for one wheel event: 1 leaves the wheel's amount as it always was, below 1
    zooms out and above 1 zooms in. A sensitivity of 1 is the standard speed; only the wheel reads it. */
export function wheelZoomFactor(deltaY: number, deltaMode: number, sensitivity: number): number {
  return Math.exp(-deltaY * (deltaMode === 1 ? LINE_DELTA : PIXEL_DELTA) * clampWheelZoom(sensitivity));
}

/** A logical range on the time scale (Lightweight Charts' visible range, without the engine's type). */
export interface LogicalSpan { from: number; to: number }

/** The visible range after one wheel zoom of `span` bars. The logical position under the pointer (`anchor`, at
    `ratio` of the plot's width) stays under it, so the bar at the crosshair does not move. Without an anchor — the
    pointer outside the plot — the right edge stays where it was, and zooming out stops once every bar fits. */
export function anchoredRange(range: LogicalSpan, anchor: number | null, ratio: number, span: number): LogicalSpan {
  if (anchor === null) {
    const to = Math.max(range.to, span - 0.5);
    return { from: to - span, to };
  }
  const from = anchor - ratio * span;
  return { from, to: from + span };
}
