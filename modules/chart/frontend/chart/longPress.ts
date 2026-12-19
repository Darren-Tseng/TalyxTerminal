/* Long-press value tooltip: hold the primary button still on the chart for about half a second and a small glass card
   shows the bar under the pointer (time, OHLC, change, volume). The timer/state machine, the content formatting and the
   card placement are pure so they can be tested without a chart; ChartBinding owns the pointer events and ChartCell
   renders the card. */
import type { Bars } from "../engine/bars";
import { formatCompact, formatPrice } from "../engine/precision";

/** How long the primary button must be held still before the tooltip appears. */
export const LONG_PRESS_MS = 500;
/** Pointer travel (px) beyond which a press is a drag/pan instead of a long press; the shown tooltip hides on it too. */
export const LONG_PRESS_MOVE_PX = 4;
/** Approximate card size used to place it beside the pointer inside the chart cell. */
export const VALUE_TOOLTIP_SIZE = { width: 196, height: 190 };

export interface ValueTooltipContent {
  /** The bar's date/time in the chart's zone (date only for daily and longer bars). */
  timeText: string;
  open: string;
  high: string;
  low: string;
  close: string;
  /** Signed change from the previous bar's close, or "—" without one. */
  change: string;
  /** Signed percentage change, absent when there is no usable previous close. */
  changePercent: string | null;
  changeDirection: "up" | "down" | "flat" | null;
  /** Compact volume, or null when the bar has none. */
  volume: string | null;
}

/** What the binding hands React to render: the pointer in cell pixels and the formatted bar values. */
export interface ValueTooltipTip {
  x: number;
  y: number;
  content: ValueTooltipContent;
}

/** The bar at `row` (global row into the feed's bars) as tooltip text, or null when the row is not a real bar. */
export function valueTooltipContent(
  bars: Pick<Bars, "time" | "open" | "high" | "low" | "close" | "volume">,
  row: number,
  precision: number,
  formatTime: (time: number) => string,
): ValueTooltipContent | null {
  if (!Number.isInteger(row) || row < 0 || row >= bars.time.length) return null;
  const open = bars.open[row], high = bars.high[row], low = bars.low[row], close = bars.close[row];
  if (![open, high, low, close].every(value => typeof value === "number" && Number.isFinite(value))) return null;
  const previous = row > 0 ? bars.close[row - 1] : null;
  let change = "—", changePercent: string | null = null, changeDirection: ValueTooltipContent["changeDirection"] = null;
  if (previous !== null && Number.isFinite(previous)) {
    const delta = close - previous;
    change = `${delta >= 0 ? "+" : ""}${formatPrice(delta, precision)}`;
    changeDirection = delta > 0 ? "up" : delta < 0 ? "down" : "flat";
    if (previous !== 0) changePercent = `${delta >= 0 ? "+" : ""}${(delta / previous * 100).toFixed(2)}%`;
  }
  const volumeValue = bars.volume[row];
  const volume = typeof volumeValue === "number" && Number.isFinite(volumeValue) ? formatCompact(volumeValue) : null;
  return {
    timeText: formatTime(bars.time[row]),
    open: formatPrice(open, precision),
    high: formatPrice(high, precision),
    low: formatPrice(low, precision),
    close: formatPrice(close, precision),
    change,
    changePercent,
    changeDirection,
    volume,
  };
}

export interface ValueTooltipPoint { x: number; y: number }
export interface ValueTooltipPosition { left: number; top: number }

/** Place the card beside the pointer (right/below by default), flipping and clamping so it stays inside the cell. */
export function valueTooltipPlacement(
  pointer: ValueTooltipPoint,
  cell: { width: number; height: number },
  size: { width: number; height: number } = VALUE_TOOLTIP_SIZE,
  gap = 14,
  pad = 8,
): ValueTooltipPosition {
  let left = pointer.x + gap;
  if (left + size.width > cell.width - pad) left = pointer.x - gap - size.width;
  left = Math.max(pad, Math.min(left, Math.max(pad, cell.width - pad - size.width)));
  let top = pointer.y + gap;
  if (top + size.height > cell.height - pad) top = pointer.y - gap - size.height;
  top = Math.max(pad, Math.min(top, Math.max(pad, cell.height - pad - size.height)));
  return { left: Math.round(left), top: Math.round(top) };
}

export interface LongPressHandlers {
  /** Whether a press may start or show now (the display toggle is on and no drawing tool, eraser, marquee or drag owns the pointer). */
  enabled(): boolean;
  /** The press was held still for the delay: show the tooltip at this pointer position. */
  show(clientX: number, clientY: number): void;
  /** Hide the tooltip (release, cancel, pointer leave, movement beyond the threshold, Esc, or the mode being turned off). */
  hide(): void;
}

/** The long-press timer and state machine: one press at a time, a still pointer for LONG_PRESS_MS shows, anything else hides. */
export class LongPressTracker {
  private origin: { clientX: number; clientY: number; pointerId?: number } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private shown = false;

  constructor(private readonly handlers: LongPressHandlers) {}

  press(clientX: number, clientY: number, pointerId?: number): void {
    this.reset();
    if (!this.handlers.enabled()) return;
    this.origin = { clientX, clientY, pointerId };
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.origin || this.shown || !this.handlers.enabled()) return;
      this.shown = true;
      this.handlers.show(this.origin.clientX, this.origin.clientY);
    }, LONG_PRESS_MS);
  }

  move(clientX: number, clientY: number, pointerId?: number): void {
    const origin = this.origin;
    if (!origin) return;
    if (origin.pointerId !== undefined && pointerId !== undefined && origin.pointerId !== pointerId) return;
    if (Math.hypot(clientX - origin.clientX, clientY - origin.clientY) > LONG_PRESS_MOVE_PX) this.reset();
  }

  release(pointerId?: number): void {
    const origin = this.origin;
    if (origin && origin.pointerId !== undefined && pointerId !== undefined && origin.pointerId !== pointerId) return;
    this.reset();
  }

  cancel(): void { this.reset(); }

  get active(): boolean { return this.origin !== null; }
  get tooltipShown(): boolean { return this.shown; }

  private reset(): void {
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
    this.origin = null;
    if (this.shown) {
      this.shown = false;
      this.handlers.hide();
    }
  }
}
