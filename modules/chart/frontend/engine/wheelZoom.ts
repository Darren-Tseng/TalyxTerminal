/* The mouse wheel's zoom: the factor the chart's visible range is scaled by for one wheel event, and the setting that
   scales it. Pure, so the wheel's speed is testable without an engine. */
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
