/* Pure price/time scale math, chart option builders, and price-scale controller for ChartView. */
import {
  CrosshairMode, PriceScaleMode,
  type AutoscaleInfo, type ChartOptionsImpl, type DeepPartial, type IChartApiBase, type ISeriesApi, type SeriesType,
} from "lightweight-charts";
import { tokenValue } from "@talyx/sdk";
import type { TimeScaleZone } from "./timeScale";
import { upperBound, type FutureBars } from "./timeMap";
import type { ChartType, MainSeries } from "./mainSeries";
import { ScaleUnit, type PriceFormat } from "./precision";
import type { ChartColors } from "./theme";
import type { PaneRect } from "./paneLayout";

export type ScaleMode = "regular" | "log" | "percent" | "indexed";
export type ScaleSide = "left" | "right";
/** In Percent and Indexed to 100 the price pane's indicator outputs go on this overlay scale, drawn in prices with the
    main scale's mapping, so they are measured from the main series' value as on TradingView (Lightweight Charts measures
    every series from its own first value). Comparisons stay on the main scale, measured from their own. */
export const MEASURED_SCALE = "measured";

export const PRICE_SCALE_MODES: Record<ScaleMode, PriceScaleMode> = {
  regular: PriceScaleMode.Normal,
  log: PriceScaleMode.Logarithmic,
  percent: PriceScaleMode.Percentage,
  indexed: PriceScaleMode.IndexedTo100,
};

export interface ChartViewOptions {
  zone: TimeScaleZone;
  type: ChartType;
  format: PriceFormat;
  colors: ChartColors;
  magnet: boolean;
  /** The box of the bars (a brick type's), null when they have none. */
  box: number | null;
  future?: FutureBars;
  panePositions?(rects: Map<string, PaneRect>): void;
  snapshot?: boolean;
  /** Clamp regular-mode Y-axis bottom margins so assets whose prices cannot be negative never show negative ticks. */
  nonNegativePrice?: boolean;
  /** Called when the user finishes dragging a single-value alert price line on the chart. */
  onAlertMoved?(alertId: string, price: number): void;
  /** Whether alert price lines may be dragged (off while a drawing tool is armed). */
  alertEditing?: boolean;
}

/** Wheel zoom sensitivity bounds (Settings → Chart). 1.0 is the standard speed. */
export const MIN_WHEEL_ZOOM = 0.1;
export const MAX_WHEEL_ZOOM = 3;
export const DEFAULT_WHEEL_ZOOM = 1;

export function clampWheelZoom(value: unknown): number {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric)) return DEFAULT_WHEEL_ZOOM;
  return Math.max(MIN_WHEEL_ZOOM, Math.min(MAX_WHEEL_ZOOM, numeric));
}

export function wheelZoomFactor(deltaY: number, deltaMode: number, sensitivity = DEFAULT_WHEEL_ZOOM): number {
  return Math.exp(-deltaY * (deltaMode === 1 ? 0.05 : 0.0015) * clampWheelZoom(sensitivity));
}

/** TradingView's cursor menu: what the pointer shows on the chart (default crosshair). `arrow` leaves the OS pointer alone. */
export type CursorMode = "crosshair" | "horizontal" | "vertical" | "dot" | "arrow";
export const CURSOR_MODES: readonly CursorMode[] = ["crosshair", "horizontal", "vertical", "dot", "arrow"];

/** A stored or missing cursor mode: anything unknown falls back to the default crosshair. */
export function cursorModeOf(value: unknown): CursorMode {
  return typeof value === "string" && (CURSOR_MODES as readonly string[]).includes(value) ? value as CursorMode : "crosshair";
}

export interface CrosshairLineVisibility { visible: boolean; labelVisible: boolean }

/** What a cursor mode draws: the LWC crosshair lines and their axis labels, whether the OS pointer is hidden (the drawn
    crosshair or dot is the pointer), and whether the small pointer dot overlay is shown. */
export interface CrosshairVisibility {
  vertLine: CrosshairLineVisibility;
  horzLine: CrosshairLineVisibility;
  hidesPointer: boolean;
  dot: boolean;
  /** A solid cross drawn at the intersection of the two lines (crosshair mode only, where both lines meet). */
  centerCross: boolean;
}

export function crosshairVisibilityFor(mode: CursorMode): CrosshairVisibility {
  const lines = (vert: boolean, horz: boolean): CrosshairVisibility => ({
    vertLine: { visible: vert, labelVisible: vert },
    horzLine: { visible: horz, labelVisible: horz },
    hidesPointer: mode !== "arrow",
    dot: mode === "dot",
    centerCross: vert && horz,
  });
  switch (mode) {
    case "horizontal": return lines(false, true);
    case "vertical": return lines(true, false);
    case "dot": return lines(false, false);
    case "arrow": return lines(false, false);
    default: return lines(true, true);
  }
}

/** The crosshair options for a mode after the synced-crosshair horizontal-line suppression (a non-comparable or off-screen
    price): the suppression only ever hides the horizontal line, it never re-shows a line the mode hides. */
export function effectiveCrosshairOptions(mode: CursorMode, horzLineSuppressed: boolean): {
  vertLine: CrosshairLineVisibility;
  horzLine: CrosshairLineVisibility;
} {
  const base = crosshairVisibilityFor(mode);
  const horzVisible = base.horzLine.visible && !horzLineSuppressed;
  return {
    vertLine: { ...base.vertLine },
    horzLine: { visible: horzVisible, labelVisible: horzVisible && base.horzLine.labelVisible },
  };
}

/** Future whitespace kept ahead of the newest bar so the crosshair and ticks reach into the future. */
export const FUTURE_AHEAD = 500;
/** Empty bars right of the newest one (TradingView's right margin). */
export const RIGHT_MARGIN = 10;
export const MIN_BAR_SPACING = 0.05;
export const DEFAULT_BAR_SPACING = 6;
export const FOOTPRINT_MIN_INITIAL_SPACING = 28;
export const FOOTPRINT_DEFAULT_SPACING = 56;
/** Normal and footprint main-pane price scale margins (footprint keeps clusters & footers above bottom 20% Volume bars). */
export const MAIN_SCALE_MARGINS = { top: 0.1, bottom: 0.08 } as const;
export const FOOTPRINT_SCALE_MARGINS = { top: 0.08, bottom: 0.25 } as const;
/** Extra vertical breathing room for indicator sub-panes (CVD/Delta/Volume) so top ticks never clip against the pane divider. */
export const SUBPANE_SCALE_MARGINS = { top: 0.16, bottom: 0.14 } as const;
/** Where the view is, kept across a new window: following the newest bar (`right` bars of margin), else from a time.
    `slotOffset`/`anchorTime` anchor by slot, not by time: how many rows the view's first row sits after the anchor
    bar (the first bar of the window it was taken on, which is row 0 there), counted in **global rows** — never in
    engine logical indexes, which move with the origin — so a prepended window restores the exact slot with the
    origin's own move taken out (monthly bars have variable lengths; a time extrapolated into the runway would drift
    by a bar or more). */
export interface TimeWindow {
  following: boolean;
  /** Bars between the view's right edge and the newest bar (negative when the view reaches past it). */
  right: number;
  width: number;
  from: number | null;
  /** Global rows from the anchor bar to the view's first row (negative inside the left runway). */
  slotOffset: number | null;
  anchorTime: number | null;
}

/** The engine's logical index of a global row: `L = G − originRow`. `originRow` is the global row of logical 0 on the
    chart's time axis (ChartView owns it, and it is the only place it is written). */
export function logicalOfRow(row: number, originRow: number): number {
  return row - originRow;
}

/** The global row an engine logical index addresses: `G = L + originRow`. */
export function rowOfLogical(logical: number, originRow: number): number {
  return logical + originRow;
}

/** A global row clamped to the rows a (possibly bounded) axis carries, `[originRow, axisEnd]`. `axisEnd` is exclusive,
    so `clampToAxis(originRow, axisEnd) === axisEnd` is the one past the last row: callers that loop over rows take
    `axisEnd - 1` themselves. */
export function clampToAxis(row: number, originRow: number, axisEnd: number): number {
  return Math.max(originRow, Math.min(axisEnd, row));
}

/** Empty bar slots allowed left of the first bar while earlier history loads (or is exhausted). With
    fixLeftEdge off the engine itself stops the right edge at the first bars (its offset correction keeps
    to >= 1), so the runway is just under one screen: panning/zooming can continue into the blank and the
    new bars land where the user already scrolled to. The navigation controller clamps every range path
    (pan, pinch, wheel, placing) to `-leftRunwaySlots(width)` as a safety net matching that wall. */
export function leftRunwaySlots(visibleWidth: number): number {
  return Math.max(0, Math.ceil(Math.max(1, visibleWidth)) - 1);
}

/** Rows the axis keeps beyond the series window on each side: enough for one frame of kinetic panning (a pan that
    outruns it stalls for a frame at the axis edge and the axis refresh restores it), and never fewer than 64. */
export function axisLead(visibleSpan: number): number {
  return Math.max(64, Math.ceil(Math.max(1, visibleSpan) / 4));
}

/** Round 18 (T4 lever ③′): a window move may defer its follower write by one frame only while the axis it has to carry
    for that frame — the union of the old and the wanted axis — stays within this many visible spans (T2's cap; a normal
    half-span pan grows the axis from ≈3 to ≈3.5 spans). Jumps, go to and wide zooms exceed it and keep the synchronous
    follower write. */
export const UNION_AXIS_SPANS = 5;

/** Whether the axis may carry `[unionOrigin, unionEnd)` for one deferred frame around a visible range: only when the
    union is at most {@link UNION_AXIS_SPANS} visible spans wide (a visible span of at least one row). */
export function unionAxisWithinCap(unionOrigin: number, unionEnd: number, fromRow: number, toRow: number): boolean {
  const span = Math.max(1, toRow - fromRow);
  return unionEnd - unionOrigin <= UNION_AXIS_SPANS * span;
}

export interface WheelRangeState {
  from: number;
  to: number;
  spacing: number;
}

export interface WheelZoomInput {
  range: { from: number; to: number };
  spacing: number;
  width: number;
  appliedBars: number;
  deltaX: number;
  deltaY: number;
  deltaMode: number;
  /** Chart setting `wheelZoomSensitivity` (0.1..3.0, default 1.0). */
  sensitivity?: number;
  /** Logical bar under the pointer; when provided with `anchorRatio`, zoom stays anchored under the pointer. */
  anchor?: number | null;
  /** Pointer horizontal position as a fraction of plot width (`0` at left edge, `1` at right edge). */
  anchorRatio?: number;
  /** Lowest logical `from` allowed (negative inside the left runway); defaults to 0 (first bar at the edge). */
  minFrom?: number;
}

/** Decide whether leaving Footprint should restore normal candlestick barSpacing, including on narrow/860px viewports. */
export function shouldRestoreNormalBarSpacing(
  currentSpacing: number,
  targetSpacing: number,
  hasSavedSpacing: boolean,
): boolean {
  if (!Number.isFinite(currentSpacing) || !Number.isFinite(targetSpacing)) return false;
  if (hasSavedSpacing) return currentSpacing > targetSpacing * 1.25;
  return currentSpacing > Math.max(targetSpacing * 1.5, FOOTPRINT_MIN_INITIAL_SPACING - 1);
}

/** Clamp bottom scale margin on non-negative instruments (e.g. equities) so Lightweight Charts never renders negative Y-axis ticks. */
export function clampNonNegativeScaleMargins(
  minValue: number,
  maxValue: number,
  desiredTop: number,
  desiredBottom: number,
  nonNegative: boolean,
): { top: number; bottom: number } {
  if (!nonNegative || !Number.isFinite(minValue) || !Number.isFinite(maxValue) || minValue < 0 || maxValue <= minValue) {
    return { top: desiredTop, bottom: desiredBottom };
  }
  if (minValue === 0) return { top: desiredTop, bottom: 0 };
  const maxSafeBottom = (minValue * (1 - desiredTop)) / maxValue;
  return { top: desiredTop, bottom: Math.max(0, Math.min(desiredBottom, maxSafeBottom)) };
}

/** Compute the next logical range and target barSpacing for a wheel event, aligned with Lightweight Charts'
    `barSpacing = width / (to - from + 1)` and the left runway bound (`from >= minFrom`) so zooming is strictly monotonic. */
export function computeWheelRange({
  range, spacing, width, appliedBars, deltaX, deltaY, deltaMode, sensitivity = DEFAULT_WHEEL_ZOOM, anchor, anchorRatio, minFrom: minFromInput = 0,
}: WheelZoomInput): WheelRangeState {
  const safeWidth = Math.max(1, width);
  const safeSpacing = Math.max(MIN_BAR_SPACING, spacing);
  const minFrom = Math.min(0, minFromInput);
  // The right wall, mirror of the left runway bound: wheel zoom/scroll never carries the right edge past the newest
  // bar plus the right margin. Without it, zooming out anchored at the mouse while following the newest bar pushes
  // `to` thousands of bars into the future whitespace (the bars compress into a sliver at the left), and the next
  // zoom-in — anchored wherever the mouse now sits over that blank — snaps the view back to the newest bars.
  const maxTo = Math.max(minFrom, appliedBars - 1 + RIGHT_MARGIN);
  const clampFrom = (from: number, span: number) => Math.max(minFrom, Math.min(from, Math.max(minFrom, maxTo - span)));
  if (Math.abs(deltaX) > Math.abs(deltaY)) {
    const shift = deltaX / safeSpacing;
    const span = Math.max(0, range.to - range.from);
    const maxFrom = appliedBars >= 2 ? appliedBars - 2 : Math.max(minFrom, range.from);
    const from = clampFrom(Math.max(minFrom, Math.min(Math.max(range.from, maxFrom), range.from + shift)), span);
    return { from, to: from + span, spacing: safeSpacing };
  }
  if (deltaY === 0) return { from: range.from, to: range.to, spacing: safeSpacing };

  const factor = wheelZoomFactor(deltaY, deltaMode, sensitivity);
  // Zooming out stops once every bar and the right margin fit (TradingView); then the left edge is the first bar.
  const fit = safeWidth / Math.max(1, appliedBars + RIGHT_MARGIN);
  const minSpacing = Math.max(MIN_BAR_SPACING, Math.min(safeSpacing, fit));
  // Stay strictly below Lightweight Charts' 0.5 * width hard cap so _correctBarSpacing() never fights wheel zoom.
  const engineMax = Math.max(minSpacing, safeWidth * 0.48);
  const maxSpacing = Math.min(engineMax, Math.max(240, safeWidth * 0.45));
  const upperSpacing = Math.max(minSpacing, Math.min(engineMax, Math.max(safeSpacing, maxSpacing)));
  if (deltaY < 0 && safeSpacing >= upperSpacing - 1e-9) {
    return { from: range.from, to: range.to, spacing: safeSpacing };
  }
  if (deltaY > 0 && safeSpacing <= minSpacing + 1e-9 && range.from <= minFrom + 1e-9) {
    return { from: range.from, to: range.to, spacing: safeSpacing };
  }
  const targetSpacing = Math.max(minSpacing, Math.min(upperSpacing, safeSpacing * factor));
  if (Math.abs(targetSpacing - safeSpacing) <= 1e-12) {
    return { from: range.from, to: range.to, spacing: safeSpacing };
  }
  const span = Math.max(0, safeWidth / targetSpacing - 1);
  if (anchor !== undefined && anchor !== null && Number.isFinite(anchor) && anchorRatio !== undefined && Number.isFinite(anchorRatio)) {
    // Exact Lightweight Charts coordinate formula: x=0 -> from - 0.5, x=width -> to + 0.5, visibleBars = span + 1.
    // Clamp at the runway bound so zooming near the left edge stops at the same wall as panning.
    const ratio = Math.max(0, Math.min(1, anchorRatio));
    const from = clampFrom(anchor + 0.5 - ratio * (span + 1), span);
    return { from, to: from + span, spacing: targetSpacing };
  }
  // No pointer anchor: keep the right edge fixed, clamped at the runway bound (zooming out from inside the
  // runway widens leftwards into it instead of snapping back to the first bar).
  const from = clampFrom(range.to - span, span);
  return { from, to: from + span, spacing: targetSpacing };
}

/** Comfortable TradingView-like initial footprint bar spacing (~18–26 columns on screen). */
export function footprintInitialSpacing(viewportWidth: number): number {
  const width = Math.max(120, Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 800);
  return Math.max(FOOTPRINT_MIN_INITIAL_SPACING, Math.min(FOOTPRINT_DEFAULT_SPACING, Math.floor(width / 22)));
}

/** Compute a logical range anchored at the newest real bar with right whitespace capped at <= 15% of viewport width. */
export function computeAnchoredRange(
  barCount: number,
  viewportWidth: number,
  barSpacing: number,
  maxRightMargin = RIGHT_MARGIN,
): { from: number; to: number; rightMargin: number } | null {
  if (barCount <= 0) return null;
  const last = barCount - 1;
  const width = Math.max(120, Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 800);
  const spacing = Math.max(0.5, Number.isFinite(barSpacing) && barSpacing > 0 ? barSpacing : DEFAULT_BAR_SPACING);
  const visibleBars = Math.max(1, width / spacing);
  // Keep right margin within 10%-12% of visible width (never scrolling into future whitespace).
  const targetMargin = Math.min(maxRightMargin, Math.max(1, Math.round(visibleBars * 0.1)));
  const rightMargin = Math.min(targetMargin, Math.max(1, Math.floor(visibleBars * 0.15)));
  const to = last + rightMargin;
  // Lightweight Charts computes barSpacing = width / (to - from + 1), so logical span is visibleBars - 1.
  const span = Math.max(0, visibleBars - 1);
  const from = to - span;
  if (from < 0) {
    // When barCount < visibleBars (e.g. 1w/1M or newly listed symbols), clamping from to 0 avoids
    // fixLeftEdge pushing rightOffset deep into FUTURE_AHEAD whitespace.
    const clampedMargin = Math.min(rightMargin, Math.max(1, Math.floor(barCount * 0.15)));
    return { from: 0, to: Math.max(last + clampedMargin, 1), rightMargin: clampedMargin };
  }
  return { from, to, rightMargin };
}

/** Build whitespace points for the rows the axis carries outside the series window, `[originRow, axisEnd)` minus
    `[firstRow, lastRow)`, plus the future bar slots past the latest bar. The axis is what the engine's time scale holds:
    the series keep logical indexes relative to it, so every axis row the window leaves out must stay on the scale — and
    nothing outside it (a time written off the axis would pull the axis back out to it; R2 in the design).
    Rows in `[coveredFirst, coveredLast)` are carried by another series on the same scale (round 18: the followers'
    one-frame-old window while a window move is deferred), so they are left off the whitespace: writing them again would
    only make the engine merge and then drop points that were on the scale already. When `coveredAt` is given, a covered
    row is skipped only if it says another series really holds it (the engine's scale is asked after the main write: a
    chart without followers, or a script that trims or shifts its rows, does not carry every row of the window). */
export function computeAxisWhitespaceTimes(
  barTimes: readonly number[],
  originRow: number,
  axisEnd: number,
  firstRow: number,
  lastRow: number,
  future: FutureBars,
  isSnapshot: boolean,
  isBrick: boolean,
  coveredFirst = 0,
  coveredLast = 0,
  coveredAt?: (row: number) => boolean,
): { time: number }[] {
  const last = barTimes[barTimes.length - 1];
  if (last === undefined) return [];
  // Snapshot/export keeps the whole history on the scale (origin 0, every row), so the exported image does not change.
  const start = isSnapshot ? 0 : Math.max(0, Math.floor(originRow));
  const end = isSnapshot ? barTimes.length : Math.min(barTimes.length, Math.max(start, Math.floor(axisEnd)));
  const times: { time: number }[] = [];
  // Only rows that exist: a row bound past the window (a window that lost the view's bars) must not put an undefined
  // time on the scale — Lightweight Charts would read the internal time of it and fail the whole paint.
  const covered = (index: number) => index >= coveredFirst && index < coveredLast && (!coveredAt || coveredAt(index));
  for (let index = start; index < firstRow && index < end; index++) if (!covered(index)) times.push({ time: barTimes[index] });
  for (let index = Math.max(lastRow, start); index < end; index++) if (!covered(index)) times.push({ time: barTimes[index] });
  if (!isSnapshot && !isBrick) {
    if (future.kind === "continuous") {
      for (let step = 1; step <= FUTURE_AHEAD; step++) times.push({ time: last + step * future.step });
    } else {
      for (
        let index = upperBound(future.open, last), end = times.length + FUTURE_AHEAD;
        index < future.open.length && times.length < end;
        index++
      ) {
        times.push({ time: future.open[index] });
      }
    }
  }
  return times;
}

export function buildChartOptions(
  element: HTMLElement,
  options: ChartViewOptions,
  initialMargins: { top: number; bottom: number },
): DeepPartial<ChartOptionsImpl<number>> {
  const { colors } = options;
  return {
    width: element.clientWidth,
    height: element.clientHeight,
    layout: {
      background: { color: colors.background },
      textColor: colors.text,
      fontSize: colors.fontSize,
      fontFamily: tokenValue("--tx-font"),
      attributionLogo: false,
      panes: { separatorColor: colors.separator, separatorHoverColor: colors.separator, enableResize: true },
    },
    grid: { vertLines: { color: colors.vertGrid }, horzLines: { color: colors.horzGrid } },
    crosshair: {
      mode: options.magnet ? CrosshairMode.MagnetOHLC : CrosshairMode.Normal,
      vertLine: { color: colors.crosshair, labelBackgroundColor: colors.crosshairLabel, style: 2, width: 1 },
      horzLine: { color: colors.crosshair, labelBackgroundColor: colors.crosshairLabel, style: 2, width: 1 },
    },
    rightPriceScale: { borderVisible: false, scaleMargins: { ...initialMargins } },
    leftPriceScale: { borderVisible: false },
    timeScale: {
      borderVisible: false,
      rightOffset: options.snapshot ? 0 : RIGHT_MARGIN,
      minBarSpacing: MIN_BAR_SPACING,
      enableConflation: true,
      conflationThresholdFactor: 1.0,
      shiftVisibleRangeOnNewBar: false,
      // Interactive charts leave the left edge free: the view scrolls into the runway left of the first bar while
      // earlier history loads (the navigation controller bounds it). Snapshots keep the first bar pinned.
      fixLeftEdge: !!options.snapshot,
      fixRightEdge: !!options.snapshot,
      lockVisibleTimeRangeOnResize: !!options.snapshot,
    },
    kineticScroll: { mouse: true, touch: true },
    handleScale: { mouseWheel: false, pinch: true, axisPressedMouseMove: true, axisDoubleClickReset: true },
    handleScroll: { mouseWheel: false, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: true },
  } as DeepPartial<ChartOptionsImpl<number>>;
}

export function buildRestyleOptions(colors: ChartColors): DeepPartial<ChartOptionsImpl<number>> {
  return {
    layout: {
      background: { color: colors.background },
      textColor: colors.text,
      panes: { separatorColor: colors.separator, separatorHoverColor: colors.separator },
    },
    grid: { vertLines: { color: colors.vertGrid }, horzLines: { color: colors.horzGrid } },
    crosshair: {
      vertLine: { color: colors.crosshair, labelBackgroundColor: colors.crosshairLabel },
      horzLine: { color: colors.crosshair, labelBackgroundColor: colors.crosshairLabel },
    },
  };
}

/** Half the widest time label ("00:00"): a label whose half would pass an end of the axis is left out. */
export function measureTimeLabelHalfWidth(colors: ChartColors): number {
  const measure = document.createElement("canvas").getContext("2d")!;
  measure.font = `${colors.fontSize}px ${colors.font}`;
  return measure.measureText("00:00").width / 2;
}

export interface ScaleControllerHost {
  chart: IChartApiBase<number>;
  getMain(): MainSeries;
  getPricePane(): number;
  getChartType(): ChartType;
}

/** Manages the main price scale mode, side, margins, measured overlay scale, and shared ScaleUnits. */
export class ChartScaleController {
  /** The side of the price scale the main series and the price pane's indicators are on. */
  side: ScaleSide = "right";
  private scaleMode: ScaleMode = "regular";
  private nonNegativePrice: boolean;
  private appliedMargins: { top: number; bottom: number };
  private marginFrame = 0;
  private measured = false;
  /** The series on the measured scale and their own fits. */
  private readonly measuredFits = new Map<ISeriesApi<SeriesType, number>, AutoscaleInfo | null>();
  private readonly units = new Map<string, ScaleUnit>();

  constructor(
    private readonly host: ScaleControllerHost,
    nonNegativePrice: boolean,
    initialMargins: { top: number; bottom: number },
  ) {
    this.nonNegativePrice = nonNegativePrice;
    this.appliedMargins = { ...initialMargins };
  }

  dispose(): void {
    if (this.marginFrame) {
      cancelAnimationFrame(this.marginFrame);
      this.marginFrame = 0;
    }
  }

  /** The unit the series on this series' price scale share (precision.ts). */
  scaleUnit(series: ISeriesApi<SeriesType, number>): ScaleUnit {
    const key = `${series.getPane().paneIndex()}/${series.options().priceScaleId}`;
    let unit = this.units.get(key);
    if (!unit) {
      unit = new ScaleUnit();
      this.units.set(key, unit);
    }
    return unit;
  }

  desiredMainMargins(): { top: number; bottom: number } {
    return this.host.getChartType() === "footprint" ? { ...FOOTPRINT_SCALE_MARGINS } : { ...MAIN_SCALE_MARGINS };
  }

  isNonNegativePrice(): boolean { return this.nonNegativePrice; }

  setNonNegativePrice(flag: boolean): void {
    if (this.nonNegativePrice === flag) return;
    this.nonNegativePrice = flag;
    this.applyMainScaleMargins(this.desiredMainMargins());
  }

  applyMainScaleMargins(margins: { top: number; bottom: number }): void {
    if (
      Math.abs(margins.top - this.appliedMargins.top) < 1e-4
      && Math.abs(margins.bottom - this.appliedMargins.bottom) < 1e-4
    ) {
      return;
    }
    this.appliedMargins = { ...margins };
    this.host.getMain().priceScale().applyOptions({ scaleMargins: this.appliedMargins });
  }

  private scheduleMainScaleMargins(margins: { top: number; bottom: number }): void {
    if (
      Math.abs(margins.top - this.appliedMargins.top) < 0.004
      && Math.abs(margins.bottom - this.appliedMargins.bottom) < 0.004
    ) {
      return;
    }
    if (this.marginFrame) cancelAnimationFrame(this.marginFrame);
    this.marginFrame = requestAnimationFrame(() => {
      this.marginFrame = 0;
      this.applyMainScaleMargins(margins);
    });
  }

  /** The main price scale: its mode, auto fit, inversion and side (moving it moves every pane's scale; indicators follow). */
  setScale(change: { mode?: ScaleMode; auto?: boolean; invert?: boolean; side?: ScaleSide }): void {
    if (change.side && change.side !== this.side) {
      this.side = change.side;
      const desired = this.desiredMainMargins();
      this.appliedMargins = { ...desired };
      const margins = { scaleMargins: desired };
      this.host.chart.applyOptions({
        leftPriceScale: { visible: this.side === "left", ...margins },
        rightPriceScale: { visible: this.side === "right", ...margins },
      });
      this.host.getMain().applyOptions({ priceScaleId: this.side });
      const pricePane = this.host.getPricePane();
      this.host.chart.panes().forEach((_, index) => {
        if (index !== pricePane) {
          for (const side of ["left", "right"]) {
            this.host.chart.priceScale(side, index).applyOptions({ scaleMargins: SUBPANE_SCALE_MARGINS });
          }
        }
      });
    }
    if (change.mode) {
      this.scaleMode = change.mode;
      this.measured = change.mode === "percent" || change.mode === "indexed";
    }
    this.host.getMain().priceScale().applyOptions({
      ...(change.mode ? { mode: PRICE_SCALE_MODES[change.mode] } : {}),
      ...(change.auto === undefined ? {} : { autoScale: change.auto }),
      ...(change.invert === undefined ? {} : { invertScale: change.invert }),
    });
    this.measuredScale();
  }

  /** The scale the price pane's indicator outputs go on. */
  indicatorScale(): string { return this.measured ? MEASURED_SCALE : this.side; }

  /** A series put on the measured scale: the scale takes the main scale's price range (no margins, the same inversion),
      so a price is at the same height on both; the series' own fit goes into the main scale's. */
  measure(series: ISeriesApi<SeriesType, number>): void {
    this.measuredFits.set(series, null);
    series.applyOptions({
      autoscaleInfoProvider: (own: () => AutoscaleInfo | null) => {
        this.measuredFits.set(series, own());
        const main = this.host.getMain();
        const height = main.getPane().getHeight();
        const top = main.coordinateToPrice(0);
        const bottom = main.coordinateToPrice(height);
        return top === null || bottom === null
          ? null
          : { priceRange: { minValue: Math.min(top, bottom), maxValue: Math.max(top, bottom) } };
      },
    });
    this.measuredScale();
  }

  forgetSeries(series: ISeriesApi<SeriesType, number>): void {
    this.measuredFits.delete(series);
  }

  private measuredScale(): void {
    if (!this.measuredFits.size) return;
    this.host.chart.priceScale(MEASURED_SCALE, this.host.getPricePane()).applyOptions({
      scaleMargins: { top: 0, bottom: 0 },
      invertScale: this.host.getMain().priceScale().options().invertScale,
    });
  }

  /** The main scale fits the measured indicator outputs too, as it fits them on its own scale otherwise. Their fits are
      from the last frame (the main scale is fitted before overlays), which no one sees. */
  readonly mainAutoscale = (own: () => AutoscaleInfo | null): AutoscaleInfo | null => {
    const base = own();
    let range = base?.priceRange ?? null;
    if (this.measured) {
      for (const [series, fitOwn] of this.measuredFits) {
        const fit = series.options().visible ? fitOwn?.priceRange : null;
        if (fit) {
          range = range
            ? { minValue: Math.min(range.minValue, fit.minValue), maxValue: Math.max(range.maxValue, fit.maxValue) }
            : fit;
        }
      }
    }
    if (range && this.nonNegativePrice && this.scaleMode === "regular") {
      if (range.minValue < 0 && range.maxValue > 0) range = { minValue: 0, maxValue: range.maxValue };
      const desired = this.desiredMainMargins();
      const clamped = clampNonNegativeScaleMargins(range.minValue, range.maxValue, desired.top, desired.bottom, true);
      this.scheduleMainScaleMargins(clamped);
    }
    return range ? { ...base, priceRange: range } : base;
  };

  autoScale(): boolean { return this.host.getMain().priceScale().options().autoScale; }
}
