/* One chart on Lightweight Charts. This folder is the only code that touches the engine.
   - Times are real UTC seconds everywhere; the display zone lives in the horizontal scale.
   - The view reads the bars it is given in place: appends and the forming bar are applied at most once per frame.
   - The engine's visible series hold only a window of the bars around the view (`firstRow` to `lastRow`); the bars
     outside it stay on the time scale as whitespace, so logical indexes are bar indexes everywhere. Lightweight Charts
     walks every row of a series on each paint after a data change, so 8 live charts of 10,000 bars would cost ~100 ms a
     tick — the window keeps the main series to five visible spans of rows (T2), and a prepend of older bars pays only
     for the rows that enter the main series (the whitespace series is still rebuilt with the window, as before 2A).
   - Following the newest bar and pointer-anchored wheel zoom are done here (the engine's own wheel handling is off;
     the view stops following once the right end is whitespace, engine spike pitfalls 5 and 6).
   - A window move of a pan or zoom may split its follower write (indicator and comparison series) over two frames while
     the axis carries the union of the old and the wanted axis (round 18, T4 lever ③′): the followers' one-frame-old
     rows stay on the axis for that frame, and the next frame writes them for the new window and shrinks the axis back. */
import {
  createChartEx, CrosshairMode, LineSeries, PriceScaleMode,
  type IChartApiBase, type ISeriesApi, type ISeriesPrimitive, type Logical, type LogicalRange, type SeriesType,
} from "lightweight-charts";
import type { Bars } from "./bars";
import { ZonedTimeScale } from "./timeScale";
import { TimeMap, type FutureBars } from "./timeMap";
import { baselineValue, BRICK_CHART_TYPES, createMainSeries, isBaseline, mainPoint, type ChartType, type MainSeries } from "./mainSeries";
import { ScaleUnit, seriesFormat, type PriceFormat } from "./precision";
import type { ChartColors } from "./theme";
import type { DrawingLayer } from "./drawingLayer";
import type { PriceLabels } from "./priceLabels";
import { PaneLayout } from "./paneLayout";
import type { DrawingSurface, PaneHit } from "../drawings/controller";
import type { Drawing, Point } from "../drawings/types";
import type { AnchoredVwapPrefix } from "../drawings/statisticalOverlays";
import {
  ChartScaleController,
  FOOTPRINT_SCALE_MARGINS,
  MAIN_SCALE_MARGINS,
  SUBPANE_SCALE_MARGINS,
  buildChartOptions,
  buildRestyleOptions,
 axisLead,
 clampToAxis,
 computeAxisWhitespaceTimes,
  crosshairVisibilityFor,
  cursorModeOf,
  FUTURE_AHEAD,
  footprintInitialSpacing,
  logicalOfRow,
  measureTimeLabelHalfWidth,
  rowOfLogical,
  unionAxisWithinCap,
  type CursorMode,
  type ChartViewOptions,
  type ScaleMode,
  type ScaleSide,
} from "./chartViewScale";
import { ChartOverlayManager, type AlertLook } from "./chartViewOverlays";
import { ALERT_GRAB, AlertLineDrag } from "./alertLineDrag";
import type { AlertLine } from "./alertLines";
import {
  ChartNavigationController,
  observeSize,
  seriesWindow,
  unobserveSize,
  windowNeedsRefresh,
  type CrosshairAt,
  type CrosshairShowOptions,
} from "./chartViewNavigation";

export {
  DEFAULT_WHEEL_ZOOM,
  FOOTPRINT_DEFAULT_SPACING,
  FOOTPRINT_MIN_INITIAL_SPACING,
  MAX_WHEEL_ZOOM,
  MEASURED_SCALE,
  MIN_WHEEL_ZOOM,
  UNION_AXIS_SPANS,
  CURSOR_MODES,
  clampNonNegativeScaleMargins,
  clampWheelZoom,
  computeAnchoredRange,
  computeWheelRange,
  crosshairVisibilityFor,
  cursorModeOf,
  footprintInitialSpacing,
  shouldRestoreNormalBarSpacing,
  unionAxisWithinCap,
  wheelZoomFactor,
  type CursorMode,
  type ChartViewOptions,
  type ScaleMode,
  type ScaleSide,
  type WheelRangeState,
  type WheelZoomInput,
} from "./chartViewScale";
export type { AlertLook } from "./chartViewOverlays";
export { centeredRange, seriesWindow, windowNeedsRefresh, type CrosshairAt, type CrosshairShowOptions } from "./chartViewNavigation";

export class ChartView implements DrawingSurface {
  readonly chart: IChartApiBase<number>;
  readonly scale: ZonedTimeScale;
  main: MainSeries;
  private readonly whitespace: ISeriesApi<"Line", number>;
  private bars: Bars;
  private future: FutureBars = { kind: "continuous", step: 60_000 };
  timeMap: TimeMap;
  private type: ChartType;
  private readonly barColorSources = new Map<object, (index: number) => string | null>();
  private applied = 0;
  /** The global row of logical 0 on this chart's time scale. Drawings, indicators, the feed and every caller outside the
      engine address bars by **global row**; the engine's logical index is `row − originRow`. This class owns it and is
      the only place it is written: WS-31a keeps it at 0 (the axis still carries every applied row) until the bounded
      axis state machine lands, so the same code path can A/B the two modes. */
  originRow = 0;
  /** One past the last global row the time axis carries (exclusive). Every series time must be inside
      `[originRow, axisEnd)` or in the future slots past `applied` (R2): the engine unions every series' times into one
      scale, so a time off the axis silently widens it back out. */
  axisEnd = 0;
  /** True while the view is re-anchored after an axis change: the logical range the engine reports meanwhile is ours. */
  private reanchoring = false;
  /** The origin the drawing layers were last laid out at: their pixels come from the axis, so a change re-draws them. */
  private drawnOrigin = 0;
  /** First bar index the visible series hold; earlier bars are whitespace on the time scale. */
  firstRow = 0;
  /** One past the last bar index the visible series hold; later bars are whitespace on the time scale too. It is the
      newest row while the view follows it, so the series carry no right margin there. */
  lastRow = 0;
  private readonly windowListeners = new Set<() => void>();
  /** Round 18: a window move has written the main series and left the follower series for the next frame, with the axis
      carrying the union of the old and the wanted axis so the followers' one-frame-old rows stay on it (see
      {@link layoutAxis} and {@link flushDeferred}). True while that deferred flush is pending. */
  private deferredFlush = false;
  /** Round 18: the rows the follower series (indicators, comparisons) were last written for, `[followerFirstRow,
      followerLastRow)`. A deferred frame leaves them on the previous window, so a move may only defer while the viewport
      showing after it is inside these rows — otherwise the newly exposed slice would have no indicator/comparison lines
      for a frame (a visible gap). Every follower write updates this, as do setBars (the binding rebuilds them for the
      new window) and barsShifted (their rows move with the bars). */
  private followerFirstRow = 0;
  private followerLastRow = 0;
  private frame = 0;
  /** The rows and newest time the whitespace series was last built for; a change rebuilds it. */
  private whitespaceKey = "";
  /** The times the whitespace series was last given, to skip a rebuild that would write the same ones again. */
  private whitespaceTimes: number[] = [];
  private readonly frameTasks = new Set<() => void>();
  private footprintCanvasActive = false;
  private mainPriceLineColor = "";
  private paneIds: string[] = ["price"];
  get pricePane(): number { return this.paneIds.indexOf("price"); }
  paneIdAt(index: number): string | null { return this.paneIds[index] ?? null; }
  private readonly paneLayout: PaneLayout;
  private readonly priceScale: ChartScaleController;
  private readonly overlays: ChartOverlayManager;
  private readonly nav: ChartNavigationController;
  /** Alert price lines can be dragged; a drawing tool being armed takes the pointer instead. */
  private readonly alertDrag: AlertLineDrag;
  /** The chart pans with the pointer; temporarily disabled while dragging an alert price line. */
  private chartPanning = true;
  /** Every label on the price scales; the main series' labels are its last price with the countdown, and the alert lines. */
  readonly labels: PriceLabels;
  /** The side of the price scale the main series and the price pane's indicators are on. */
  get side(): ScaleSide { return this.priceScale.side; }
  set side(value: ScaleSide) { this.priceScale.side = value; }
  /** Value of one price unit for position readouts, when the instrument says it. */
  pointValue: number | null = null;
  /** Optional pre-window VWAP prefix resolver for long Anchored VWAP drawings. */
  avwapPrefixResolver: ((drawing: Drawing) => AnchoredVwapPrefix | null) | null = null;
  /** The cursor style of the chart: crosshair lines, horizontal/vertical only, a pointer dot, or the plain OS arrow. */
  private cursorMode: CursorMode = "crosshair";
  /** The small dot drawn at the pointer in Dot mode (pointer-events: none). */
  private cursorDot: HTMLElement | null = null;
  /** The solid cross drawn at the crosshair lines' intersection in Crosshair mode (pointer-events: none). */
  private cursorCross: HTMLElement | null = null;
  /** The crosshair intersection in element coordinates, from the last pointer crosshair move. */
  private crossPoint: { x: number; y: number } | null = null;
  private stopCrosshairCentre: (() => void) | null = null;
  /** True while a drawing tool, the eraser or a marquee owns the pointer: no pointer dot. */
  private dotSuppressed = false;
  private pointerPosition: { x: number; y: number } | null = null;

  constructor(readonly element: HTMLElement, private options: ChartViewOptions, bars: Bars) {
    this.paneLayout = new PaneLayout(element, tops => this.options.panePositions?.(tops));
    const initialMargins = options.type === "footprint" ? FOOTPRINT_SCALE_MARGINS : MAIN_SCALE_MARGINS;
    const { colors } = options;
    this.scale = new ZonedTimeScale(options.zone);
    this.chart = createChartEx<number, ZonedTimeScale>(
      element,
      this.scale,
      buildChartOptions(element, options, initialMargins),
    );
    const half = measureTimeLabelHalfWidth(colors);
    this.scale.fits = time => {
      const x = this.chart.timeScale().timeToCoordinate(time);
      return x === null || (x - half >= 0 && x + half <= this.chart.timeScale().width());
    };
    this.type = options.type;
    this.bars = bars;
    if (options.future) this.future = options.future;
    this.timeMap = new TimeMap(bars, this.future);
    this.priceScale = new ChartScaleController(
      { chart: this.chart, getMain: () => this.main, getPricePane: () => this.pricePane, getChartType: () => this.type },
      options.nonNegativePrice === true,
      initialMargins,
    );
    this.main = createMainSeries(this.chart, this.type, colors, options.format, this.side);
    this.overlays = new ChartOverlayManager(this.overlayHost(), colors);
    this.alertDrag = new AlertLineDrag(this.alertDragHost(), options.alertEditing !== false);
    this.labels = this.overlays.labels;
    this.main.applyOptions({ autoscaleInfoProvider: this.priceScale.mainAutoscale });
    // On a scale of its own: a price scale formats its labels with its first series, and this one must never be that.
    this.whitespace = this.chart.addSeries(LineSeries, {
      visible: false, lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false,
      autoscaleInfoProvider: () => null, priceScaleId: "whitespace",
    });
    this.chart.panes()[0].setStretchFactor(3);
    this.nav = new ChartNavigationController(this.navigationHost(element));
    this.chart.timeScale().subscribeVisibleLogicalRangeChange(this.followWindow);
    observeSize(element, this);
    element.tabIndex = -1;
    element.style.outline = "none";
    this.setBars(bars, options.box);
    this.attachDrawingLayers();
    this.attachCursorDot();
    this.setCursorMode("crosshair");
  }

  private overlayHost() {
    return {
      chart: this.chart, scale: this.scale, getMain: () => this.main, getPricePane: () => this.pricePane,
      getWhitespace: () => this.whitespace, getColors: () => this.options.colors, getBars: () => this.bars,
      getTimeMap: () => this.timeMap, getType: () => this.type, isFootprintCanvasActive: () => this.footprintCanvasActive,
      getSide: () => this.side, getPointValue: () => this.pointValue,
      getAvwapPrefix: (drawing: Drawing) => this.avwapPrefixResolver?.(drawing) ?? null,
      getOriginRow: () => this.originRow, getFirstRow: () => this.firstRow,
      toRow: (logical: number) => this.toRow(logical), xAtRow: (row: number) => this.xAtRow(row),
      onAxis: (row: number) => this.onAxis(row),
    };
  }

  private alertDragHost() {
    return {
      element: this.element,
      paneAt: (clientX: number, clientY: number) => { const hit = this.paneAt(clientX, clientY); return hit ? { pane: hit.pane, y: hit.y } : null; },
      localY: (clientX: number, clientY: number) => this.local(this.pricePane, clientX, clientY).y,
      pricePane: () => this.pricePane,
      yToPrice: (y: number) => this.main.coordinateToPrice(y),
      priceToY: (price: number) => this.main.priceToCoordinate(price),
      lineAt: (y: number) => this.overlays.alertLineNear(y, ALERT_GRAB),
      hasLine: (key: string) => this.overlays.hasAlertLine(key),
      preview: (key: string, price: number) => this.overlays.previewAlertPrice(key, price),
      precision: () => this.options.format.precision,
      nonNegativePrice: () => this.priceScale.isNonNegativePrice(),
      setPanning: (on: boolean) => this.setChartPanning(on),
      onMoved: (alertId: string, price: number) => this.options.onAlertMoved?.(alertId, price),
    };
  }

  private setChartPanning(on: boolean): void {
    if (on === this.chartPanning) return;
    this.chartPanning = on;
    this.chart.applyOptions(on
      ? { handleScroll: { pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: true }, handleScale: { axisPressedMouseMove: true } }
      : { handleScroll: { pressedMouseMove: false, horzTouchDrag: false, vertTouchDrag: false }, handleScale: { axisPressedMouseMove: false } });
  }

  private navigationHost(element: HTMLElement) {
    return {
      element, chart: this.chart, getMain: () => this.main, getBars: () => this.bars,
      getTimeMap: () => this.timeMap, getType: () => this.type, getBox: () => this.options.box,
      getApplied: () => this.applied, getOrigin: () => this.originRow,
      getPricePaneHeight: () => this.chart.panes()[this.pricePane]?.getHeight() ?? 0,
      setAutoScale: () => this.setScale({ auto: true }),
    };
  }

  dispose(): void {
    this.alertDrag.dispose();
    this.nav.dispose();
    this.paneLayout.dispose();
    if (this.cursorDot) this.detachCursorDot();
    cancelAnimationFrame(this.frame);
    this.frameTasks.clear();
    this.deferredFlush = false;
    this.priceScale.dispose();
    unobserveSize(this.element, this);
    this.chart.timeScale().unsubscribeVisibleLogicalRangeChange(this.followWindow);
    this.chart.remove();
  }

  // ── data ──────────────────────────────────────────────────────────────

  /** A whole new window of bars (open, replace, scrolled back) and their box. The view keeps its place in time. */
  setBars(bars: Bars, box: number | null): void {
    this.nav.resetPendingWheel();
    // A whole-window replace stays synchronous and resolves a pending deferral: the followers are written for the new
    // window once the new axis, main series and whitespace are in place (see below), so no old follower row is left off
    // the new axis and the merged time scale is final before the placement reads the engine's range (round 18).
    const hadDeferred = this.deferredFlush;
    this.deferredFlush = false;
    let flushed = !hadDeferred;
    const currentRange = this.chart.timeScale().getVisibleLogicalRange();
    const previous = this.bars, previousApplied = this.applied;
    // Older bars prepended (a history backfill, or the window sliding past its resident budget): the newest bar stays
    // where it was, so the view is anchored by its slot even when it reaches the newest bar. At max zoom-out the
    // visible span is wider than the window, which makes a head-pinned view look "following" (its right edge is past
    // the last bar); anchoring by the right margin there would drag the view right by every prepended row.
    const previousFirst = previous.time[0], nextFirst = bars.time[0];
    const grewOlder = previousFirst !== undefined && nextFirst !== undefined && nextFirst < previousFirst;
    let keep = this.nav.keptWindow();
    // A same-series window that arrives without its keep (a short window re-anchoring its spacing, or a window replaced
    // before its first paint) still must not take the user to the newest bar: keep the slot the view is on. Only an
    // empty previous window (another series loading) has no place of its own — the next one opens at the newest bar.
    // The range is logical, the rows compared with it are global: convert once here (the old axis is still in place).
    if (!keep && previousApplied > 0 && previous.time.length && currentRange) {
      const rangeTo = this.toRow(currentRange.to), rangeFrom = this.toRow(currentRange.from);
      if (rangeTo < previousApplied - 1) {
        keep = {
          following: false, right: previousApplied - 1 - rangeTo, width: currentRange.to - currentRange.from,
          from: this.timeMap.toTime(rangeFrom), slotOffset: rangeFrom, anchorTime: previous.time[0],
        };
      }
    }
    const placing = this.nav.beginPlacing(bars.time.length ? keep : null);
    try {
      this.bars = bars;
      this.overlays.invalidateGeometry?.();
      this.options = { ...this.options, box };
      this.timeMap = new TimeMap(bars, this.future);
      const last = bars.time.length - 1;
      // The series window starts from the same slot the view will be restored to (exact inside the left runway too).
      // A head-pinned view at max zoom-out reads as "following" (its right edge is past the newest bar) but its place is the
      // slot, exactly like a prepended window: anchoring it by the right margin moves it right by the rows the window adds.
      const pinnedPastEnd = keep !== null && keep.right < 0;
      const restored = keep ? this.nav.restoredFrom(keep, grewOlder || pinnedPastEnd) : null;
      const target = !keep ? last - 200 : restored ?? ((keep.following && !grewOlder && !pinnedPastEnd) || keep.from === null ? last - keep.right - keep.width : this.timeMap.toLogical(keep.from) ?? 0);
      // A restored slot past the window (a window that dropped the bars the view was on) falls back to the newest bars
      // the window has: the series window never starts past the bars it holds, and no empty row time reaches the scale.
      const from = keep && target > last && last >= 0 ? Math.max(0, last - keep.width) : target;
      // The window opens around the slot with the same slack the view's own range gets (a window with no place of its own
      // opens at the newest bars, where the view follows the newest bar and the right margin is none).
      const width = keep?.width ?? 200;
      const window = seriesWindow(from, from + width, bars.time.length, !keep || keep.following);
      this.firstRow = window.first;
      this.lastRow = window.last;
      this.applied = bars.time.length;
      // The axis the view will be placed on: the window it opens with, its lead, and the slot the view is restored to.
      const lead = axisLead(width);
      this.originRow = this.options.snapshot ? 0 : Math.max(0, Math.min(window.first, Math.floor(from) - lead));
      this.axisEnd = this.options.snapshot
        ? bars.time.length
        : Math.max(this.originRow, Math.min(bars.time.length, Math.max(window.last, Math.ceil(from + width) + 1 + lead)));
      this.main.setData(this.allPoints());
      this.syncMainPriceLineColor();
      if (isBaseline(this.type) && bars.time.length) this.main.applyOptions({ baseValue: { type: "price", price: baselineValue(bars) } });
      this.whitespaceKey = "";
      this.extendFuture();
      this.originChanged();
      // A pending deferral is resolved here: the followers are written for the new window on the new axis, so the merged
      // time scale is final before the placement below reads the engine's range.
      if (hadDeferred) {
        this.frameTasks.delete(this.flushDeferred);
        this.flushWindowListeners();
        flushed = true;
      }
      // The first bars of a window open at the newest bar; later windows keep the user's place in time. Not animated: a
      // window that comes during the animation would take its passing place for the user's.
      if (keep) {
        this.nav.restoreWindow(keep, grewOlder || pinnedPastEnd);
        // The range the engine took is the one the window is placed against (a clamped restore lands elsewhere).
        const range = this.chart.timeScale().getVisibleLogicalRange();
        if (range) this.placeWindow(range.from, range.to, this.nav.isFollowing());
      } else if (bars.time.length) this.anchorToLatest(this.type === "footprint" ? footprintInitialSpacing(this.viewportWidth()) : undefined);
    } finally {
      // The range the window asked for is reported even when the engine refused part of it: a frame left "placing"
      // would swallow every later range event, and the next window would restore a stale place.
      this.nav.finishPlacing(placing);
      // A replace that threw before the followers were written leaves the deferral pending: the queued task (still in
      // frameTasks) runs on the next frame instead of being lost.
      if (hadDeferred && !flushed) this.deferredFlush = true;
    }
    // The binding rebuilds the followers for the new window right after a replace, and a replace that resolved a pending
    // deferral wrote them above: either way they hold the new window's rows now.
    this.followerFirstRow = this.firstRow;
    this.followerLastRow = this.lastRow;
  }

  /** The bars object grew or its last bar changed in place; drawn on the next frame. */
  barsChanged(): void { this.schedule(() => this.flushBars()); }

  /** What follows the loaded bars (Market's bar times, or a fixed step). */
  setFuture(future: FutureBars): void {
    this.future = future;
    this.timeMap = new TimeMap(this.bars, future);
    this.whitespaceKey = "";
    this.extendFuture();
    this.overlays.redrawDrawingLayers();
    this.overlays.notifyPaint();
  }

  fitSnapshot(): void { this.nav.fitSnapshot(); this.syncAxisToView(); }

  private barColorAt(index: number): string | null {
    let chosen: string | null = null;
    for (const source of this.barColorSources.values()) {
      const color = source(index);
      if (color) chosen = color;
    }
    return chosen;
  }

  private point(index: number) {
    const point = mainPoint(this.type, this.bars, index, this.options.colors, this.options.box);
    if (this.type === "footprint" && this.footprintCanvasActive) return point;
    const color = this.barColorSources.size ? this.barColorAt(index) : null;
    if (!color) return point;
    if (this.type === "hollow_candles") {
      const rising = this.bars.close[index] >= this.bars.open[index];
      return { ...point, color: rising ? this.options.colors.clear : color, wickColor: color, borderColor: color };
    }
    return { ...point, color, wickColor: color, borderColor: color };
  }

  /** The series' points are the window's rows: bars that came since are the next flush's (setting them here would put
      the series ahead of what the flush updates from). */
  private allPoints() {
    const points = [];
    const last = Math.min(this.lastRow, this.applied);
    for (let index = this.firstRow; index < last; index++) points.push(this.point(index));
    return points;
  }

  /** The unit the series on this series' price scale share (precision.ts). */
  scaleUnit(series: ISeriesApi<SeriesType, number>): ScaleUnit { return this.priceScale.scaleUnit(series); }

  /** The series window follows the view (see the header): set again from a new first or last row, the indicators with it.
      A range that has left the axis (a fast pan, a zoom-out, a jump) rebuilds the axis around it in the same task. */
  private readonly followWindow = (range: LogicalRange | null) => {
    if (this.reanchoring || !range || this.applied === 0) return;
    const fromRow = this.toRow(range.from), toRow = this.toRow(range.to);
    if (this.axisNeedsRefresh(fromRow, toRow) || windowNeedsRefresh(fromRow, toRow, this.applied, this.firstRow, this.lastRow)) {
      this.schedule(this.moveWindow);
    }
  };

  /** Whether the axis no longer covers the view and the window it has to hold (then it is rebuilt around them). */
  private axisNeedsRefresh(fromRow: number, toRow: number): boolean {
    return !this.onAxis(Math.floor(fromRow)) || !this.onAxis(Math.ceil(toRow))
      || this.firstRow < this.originRow || this.lastRow > this.axisEnd;
  }

  private readonly moveWindow = () => {
    const range = this.chart.timeScale().getVisibleLogicalRange();
    // The window-follow task of a pan or zoom may defer its follower write by one frame (round 18): every other
    // placement (jumps, replaces, a fresh window) stays synchronous.
    if (range) this.placeWindow(range.from, range.to, this.nav.isFollowing(), true);
  };

  /** Put the series window around a visible (logical) range; the placement rule, {@link seriesWindow}, counts rows. */
  private placeWindow(from: number, to: number, following: boolean, defer = false): void {
    this.placeWindowRows(this.toRow(from), this.toRow(to), following, defer);
  }

  /** Place the window — and the axis it needs — around a visible **global** range. */
  private placeWindowRows(fromRow: number, toRow: number, following: boolean, defer = false): void {
    const { first, last } = seriesWindow(fromRow, toRow, this.applied, following);
    this.layoutAxis(fromRow, toRow, first, last, defer);
  }

  /** Put the window around the range on screen (after a jump or a programmatic placement). */
  private placeWindowFromView(): void {
    const range = this.chart.timeScale().getVisibleLogicalRange();
    if (range) this.placeWindow(range.from, range.to, this.nav.isFollowing());
  }

  private wantedAxis(fromRow: number, toRow: number, first: number, last: number): { origin: number; end: number } {
    const span = Math.max(1, toRow - fromRow), lead = axisLead(span);
    const origin = this.options.snapshot ? 0 : Math.max(0, Math.min(first, Math.floor(fromRow) - lead));
    const end = this.options.snapshot
      ? this.applied
      : Math.max(origin, Math.min(this.applied, Math.max(last, Math.ceil(toRow) + 1 + lead)));
    return { origin, end };
  }

  /** Put the window and its axis around a visible global range. Only the window-follow task (`moveWindow`) passes
      `defer`: a move whose union axis stays within {@link UNION_AXIS_SPANS} visible spans **and** whose viewport stays
      inside the rows the followers were last written for writes the main series now and leaves the follower series
      (indicators, comparisons) for the next frame (round 18 — T4 lever ③′). The axis carries the union of the old and the
      wanted axis until then, so the followers' one-frame-old rows stay on the scale (R2), the viewport is fully covered by
      them (no visible gap), and the frame keeps the same rows on screen; the next frame writes them for the new window and
      shrinks the axis back (see {@link flushDeferred}). Every other case — a union past the cap, a viewport reaching past
      the followers' rows (a jump, go to, timeframe switch, a wide zoom), a whole-window replace, a drop with a shift,
      snapshot/export — keeps the synchronous follower write. */
  private layoutAxis(fromRow: number, toRow: number, first: number, last: number, defer = false): void {
    const { origin, end } = this.wantedAxis(fromRow, toRow, first, last);
    const pending = this.deferredFlush;
    const windowChanged = first !== this.firstRow || last !== this.lastRow;
    if (!pending && !windowChanged && origin === this.originRow && end === this.axisEnd) return;
    if (defer && !this.options.snapshot && this.followersCover(fromRow, toRow)) {
      const unionOrigin = Math.min(this.originRow, origin), unionEnd = Math.max(this.axisEnd, end);
      if (unionAxisWithinCap(unionOrigin, unionEnd, fromRow, toRow)) {
        // Frame N: the main series takes the new window; the axis carries the union so the followers' one-frame-old rows
        // stay inside it; the follower write is the next frame's.
        this.originRow = unionOrigin;
        this.axisEnd = unionEnd;
        this.setSeriesWindow(first, last);
        // The followers still hold the previous window: those rows are on the scale already, so the whitespace only carries
        // the union rows neither the new window nor the followers hold (usually none — the future slots alone). The engine's
        // scale is asked after the main write, so a follower that does not actually carry a row (a script trimming or
        // shifting its rows with show_last/offset) leaves that row on the whitespace instead of off every series.
        this.extendFuture(this.followerFirstRow, this.followerLastRow, true);
        this.reanchor(fromRow, toRow);
        this.originChanged();
        if (!pending) {
          this.deferredFlush = true;
          this.schedule(this.flushDeferred);
        }
        return;
      }
    }
    // Synchronous path (today's behaviour): the axis shrinks to the wanted one now and the followers are written for
    // the window in this frame; a pending deferral is resolved by the same write.
    this.deferredFlush = false;
    this.frameTasks.delete(this.flushDeferred);
    this.originRow = origin;
    this.axisEnd = end;
    this.setSeriesWindow(first, last);
    if (pending || windowChanged) this.flushWindowListeners();
    this.extendFuture();
    this.reanchor(fromRow, toRow);
    this.originChanged();
  }

  /** Round 18, frame N+1 of a deferred window move: the axis becomes the one the window wants now, the followers write
      their rows for the current window on it (the old follower rows are replaced in the same task), the whitespace is
      rebuilt for the shrunken axis, and the same global rows are re-anchored under the new origin. A sync move, a replace
      or dispose resolves or cancels the deferral, in which case this task does nothing. */
  private readonly flushDeferred = () => { this.flushDeferredNow(); };

  /** The deferred flush itself (a prototype method so the unit harness can drive it beside the other window methods). */
  private flushDeferredNow(): void {
    if (!this.deferredFlush) return;
    this.deferredFlush = false;
    const range = this.chart.timeScale().getVisibleLogicalRange();
    const fromRow = range ? this.toRow(range.from) : this.firstRow;
    const toRow = range ? this.toRow(range.to) : Math.max(this.firstRow, this.lastRow - 1);
    const { origin, end } = this.wantedAxis(fromRow, toRow, this.firstRow, this.lastRow);
    // The axis state is set to the wanted axis before the follower write, so their `onAxis` clamp is the one a synchronous
    // move would have (a projection past the window cannot land outside the axis this frame ends up carrying, R2). The
    // engine's own scale still holds the union rows on the whitespace series until the rebuild right after, and the
    // followers' one-frame-old rows are replaced by their `setData` in this same task — nothing is painted in between.
    this.originRow = origin;
    this.axisEnd = end;
    this.flushWindowListeners();
    this.extendFuture();
    this.reanchor(fromRow, toRow);
    this.originChanged();
  }

  /** Every follower series (indicators, comparisons) writes its rows for the current window again. */
  private flushWindowListeners(): void {
    for (const listener of this.windowListeners) listener();
    this.followerFirstRow = this.firstRow;
    this.followerLastRow = this.lastRow;
  }

  /** Whether the followers hold rows for the whole viewport `[fromRow, toRow]` (round 18): the engine walks the pane's
      strict range `floor(from) … ceil(to)` and draws a bar reaching half a spacing past its centre, so bars one row
      outside the centre range can still show at the plot edge. A deferred frame leaves the followers on the previous
      window, so every row the engine may draw must be a row they were last written for. */
  private followersCover(fromRow: number, toRow: number): boolean {
    // No follower series at all (no indicator, no comparison): nothing carries the previous window's rows on a deferred
    // frame, and the synchronous write sets the main series once anyway.
    if (this.windowListeners.size === 0) return false;
    return Math.floor(fromRow) >= this.followerFirstRow && Math.ceil(toRow) < this.followerLastRow;
  }

  /** The drawings are placed in pixels from the axis: an origin change moves every one of them, so they are laid out
      again on the next paint. */
  private originChanged(): void {
    if (this.drawnOrigin === this.originRow) return;
    this.drawnOrigin = this.originRow;
    this.overlays.redrawDrawingLayers();
  }

  /** Move the view back onto the rows it shows after the axis changed: the same bars keep their global rows, and their
      logical indexes follow from the new origin — recomputed, never measured. */
  private reanchor(fromRow: number, toRow: number): void {
    const range = this.chart.timeScale().getVisibleLogicalRange();
    const from = fromRow - this.originRow, to = toRow - this.originRow;
    if (range && Math.abs(range.from - from) < 1e-6 && Math.abs(range.to - to) < 1e-6) return;
    this.reanchoring = true;
    try {
      this.chart.timeScale().setVisibleLogicalRange({ from, to });
    } finally {
      this.reanchoring = false;
    }
  }

  /** Give the series the rows `[first, last)`. Both ends stay on the axis: a row outside it would write a time the axis
      does not carry and pull the axis back out to it (R2). */
  private setSeriesWindow(first: number, last: number): void {
    const start = Math.max(this.originRow, Math.min(first, this.axisEnd));
    const end = Math.max(start, Math.min(last, this.axisEnd));
    if (start === this.firstRow && end === this.lastRow) return;
    this.firstRow = start;
    this.lastRow = end;
    this.main.setData(this.allPoints());
  }

  /** Rebuild the whitespace when the rows or times it has to carry changed (a new axis, a moved window, a new bar, a new
      future map). Identical times are not written again: a prepend and a tail drop keep the same axis times. Rows in
      `[coveredFirst, coveredLast)` are already carried by another series (the followers' one-frame-old window while a
      deferral is pending) and are left off the whitespace. */
  private extendFuture(coveredFirst = 0, coveredLast = 0, verifyCovered = false): void {
    const times = this.bars.time, count = times.length;
    if (count === 0) {
      if (this.whitespaceKey !== "" || this.whitespaceTimes.length) {
        this.whitespaceKey = "";
        this.whitespaceTimes = [];
        this.whitespace.setData([]);
      }
      return;
    }
    const key = [this.originRow, this.axisEnd, this.firstRow, this.lastRow, coveredFirst, coveredLast, verifyCovered ? 1 : 0, count, times[0], times[count - 1]].join("|");
    if (key === this.whitespaceKey) return;
    this.whitespaceKey = key;
    // With verifyCovered, a covered row is skipped only when the engine's time scale holds it through another series after
    // the main write, and it is not a row the whitespace itself still carries (which would otherwise drop off the scale).
    let carried: Set<number> | undefined;
    const coveredAt = verifyCovered
      ? (row: number) => {
        carried ??= new Set(this.whitespaceTimes);
        const time = times[row];
        return time !== undefined && !carried.has(time) && this.chart.timeScale().timeToIndex(time, false) !== null;
      }
      : undefined;
    const points = computeAxisWhitespaceTimes(
      times, this.originRow, this.axisEnd, this.firstRow, this.lastRow,
      this.future, !!this.options.snapshot, BRICK_CHART_TYPES.has(this.type), coveredFirst, coveredLast, coveredAt,
    );
    if (points.length === this.whitespaceTimes.length && points.every((point, index) => point.time === this.whitespaceTimes[index])) return;
    this.whitespaceTimes = points.map(point => point.time);
    this.whitespace.setData(points);
  }

  /** A view placed from times (go to date, a time range, a timeframe centre): rebuild the axis around it, then the window. */
  private placeFromTimes(): void { this.syncAxisToView(); this.placeWindowFromView(); }

  /** Run the axis check after the navigation controller placed the view from a time (a jump, a range, a centre). */
  private syncAxisToView(): void {
    if (!this.bars.time.length) return;
    const range = this.chart.timeScale().getVisibleLogicalRange();
    if (!range) return;
    const fromRow = this.toRow(range.from), toRow = this.toRow(range.to);
    if (!this.axisNeedsRefresh(fromRow, toRow)) return;
    this.layoutAxis(fromRow, toRow, this.firstRow, this.lastRow);
  }

  /** Rows were inserted at or removed from the ends of the bars object in place: `prepended` older rows went in at index
      0, `droppedBefore` oldest rows came off the front and `droppedAfter` newest rows off the end (a stream `prepend`
      with the budget's drops, or an `append` with `dropBefore`). The surviving bars keep their identity but their global
      rows move by `prepended − droppedBefore`, so the view's rows move with them and the origin moves by the same count:
      the same bars keep the same logical range, and nothing is measured. A prepend entirely before the axis sets no
      series data at all. */
  barsShifted(prepended: number, droppedBefore: number, droppedAfter: number): void {
    const count = this.bars.time.length;
    const delta = prepended - droppedBefore;
    if (delta === 0 && droppedAfter === 0) return;
    const dropped = droppedBefore > 0 || droppedAfter > 0;
    const pending = this.deferredFlush;
    const following = this.nav.isFollowing();
    const range = this.chart.timeScale().getVisibleLogicalRange();
    const fromRow = range ? this.toRow(range.from) : this.firstRow;
    const toRow = range ? this.toRow(range.to) : this.lastRow;
    // A following view moves with the newest row, whose rows went with `droppedAfter`; any other view keeps the bars it
    // shows, which moved by `delta`.
    const shift = following ? delta - droppedAfter : delta;
    const rows = Math.max(0, Math.min(count, this.applied + delta - droppedAfter));
    this.applied = rows;
    this.originRow = Math.max(0, Math.min(rows, this.originRow + delta));
    this.axisEnd = Math.max(this.originRow, Math.min(rows, this.axisEnd + delta));
    this.firstRow = Math.max(this.originRow, Math.min(rows, this.firstRow + delta));
    this.lastRow = Math.max(this.firstRow, Math.min(rows, this.lastRow + delta));
    this.whitespaceKey = "";
    // A pending deferral survives a pure shift: the old follower rows lie in the shifted union (their times did not
    // change) and their coverage moves with them. A drop may take rows the followers still hold: when the axis has to be
    // re-laid below, layoutAxis writes the followers synchronously after it set the wanted axis (so their rows, and any
    // projection, sit on the axis this frame ends up carrying); otherwise they are written here for the shifted window.
    if (!(dropped && pending)) {
      this.followerFirstRow = Math.max(this.originRow, Math.min(rows, this.followerFirstRow + delta));
      this.followerLastRow = Math.max(this.originRow, Math.min(rows, this.followerLastRow + delta));
      if (this.followerLastRow < this.followerFirstRow) { this.followerFirstRow = 0; this.followerLastRow = 0; }
    }
    this.reanchor(fromRow + shift, toRow + shift);
    this.originChanged();
    this.syncMainPriceLineColor();
    // The view or the window left the axis (rows entered at the head, rows were dropped under a following view, the
    // window was pinned at a wall): the axis is rebuilt around them. A pure prepend without a pending deferral moves
    // every bar, row, window and range by the same delta and leaves the whitespace's times as they are: rebuilding the
    // axis here first would only write the shifted stale window's rows for the follow task to replace them in the same
    // frame — round 18: that transient whitespace write made a backfill frame exceed T4. A shift that drops the newest
    // rows (which moves the future slots past them) or resolves a pending deferral keeps its axis/whitespace work here,
    // alone in this event's frame, so the follow frame stays with its single window/follower write.
    const viewFrom = fromRow + shift, viewTo = toRow + shift;
    if (this.axisNeedsRefresh(viewFrom, viewTo) || windowNeedsRefresh(viewFrom, viewTo, rows, this.firstRow, this.lastRow)) {
      if (dropped || pending) {
        this.layoutAxis(viewFrom, viewTo, this.firstRow, this.lastRow);
        // A drop whose shift left nothing to re-lay takes layoutAxis's early return (no deferral pending, same window and
        // axis) — the newest rows still left, so the future slots on the whitespace moved: rebuild them here.
        if (this.whitespaceKey === "") this.extendFuture();
        // The shifted window may still be due for a move (the view is near an edge, or at a wall); the follow task reads
        // the range the re-anchor wrote and places it, as a range change would.
        if (windowNeedsRefresh(viewFrom, viewTo, rows, this.firstRow, this.lastRow)) this.schedule(this.moveWindow);
      } else {
        this.schedule(this.moveWindow);
      }
    } else {
      if (dropped && pending) {
        this.deferredFlush = false;
        this.frameTasks.delete(this.flushDeferred);
        this.flushWindowListeners();
      }
      if (pending && !dropped) this.extendFuture(this.followerFirstRow, this.followerLastRow, true);
      else this.extendFuture();
    }
  }

  /** The series window moved: series that follow the bars set their data again from `firstRow` to `lastRow`. */
  onWindow(listener: () => void): () => void {
    this.windowListeners.add(listener);
    return () => this.windowListeners.delete(listener);
  }

  /** The bars object grew or its last bar changed in place: append the rows the window holds, or set the whole window
      when more than one row came (see below). */
  private flushBars(): void {
    const bars = this.bars, count = bars.time.length;
    if (count === 0) return;
    // More than the forming bar and the next: the rest of a window sent in pieces (a replace of its first rows, then
    // appends), or bars missed while the source was away. Set as one window, which keeps the place the replace asked for.
    if (count - this.applied > 1) {
      const pendingDeferral = this.deferredFlush;
      this.setBars(bars, this.options.box);
      // setBars writes the followers itself when it resolved a pending deferral; otherwise they are still notified here.
      if (!pendingDeferral) this.flushWindowListeners();
      return;
    }
    const following = this.nav.isFollowing();
    const before = this.applied;
    // Back on the newest bar before the window followed it (a fast scroll back between two frames): the rows between its
    // last row and the newest bar are not in the series, so the window is placed again rather than updated row by row.
    if (following && before > 0 && this.lastRow !== before) {
      const range = this.chart.timeScale().getVisibleLogicalRange();
      if (range) this.placeWindow(range.from, range.to, true);
      this.lastRow = before;
    }
    // Following the newest bar keeps it the series' last row: the right margin never grows while the view follows it.
    if (following) this.lastRow = count;
    for (let index = Math.max(this.firstRow, this.applied - 1); index < Math.min(count, this.lastRow); index++) this.main.update(this.point(index));
    this.applied = count;
    // Appending keeps every row's global row: the origin does not move. The axis tail grows with the newest row it must
    // hold; the whitespace tail past the window is empty when following, so only the future slots are written again.
    this.axisEnd = Math.max(this.firstRow, Math.min(count, Math.max(this.axisEnd, this.lastRow)));
    this.syncMainPriceLineColor();
    if (count > before) {
      this.extendFuture();
      if (following) this.nav.shift(count - before);
    }
  }

  /** Resize called by the shared ResizeObserver; does not broadcast range changes to other charts. */
  resize(width: number, height: number): void {
    this.nav.resize(width, height);
    this.overlays.notifyPaint();
  }

  // ── look ──────────────────────────────────────────────────────────────

  setType(type: ChartType, format: PriceFormat): void {
    if (type === this.type) return;
    const leavingFootprint = this.type === "footprint" && type !== "footprint";
    const brickChanged = BRICK_CHART_TYPES.has(type) !== BRICK_CHART_TYPES.has(this.type);
    this.type = type;
    if (leavingFootprint) this.footprintCanvasActive = false;
    this.replaceMain(format);
    this.priceScale.applyMainScaleMargins(this.priceScale.desiredMainMargins());
    if (leavingFootprint) this.restoreNormalBarSpacing();
    if (brickChanged) {
      this.whitespaceKey = "";
      this.extendFuture();
    }
  }

  /** Chart settings › Symbol and Canvas, or global theme, changed colours: canvas, scales, panes, crosshair,
      drawing layers and the main series all update in place while keeping the visible range. */
  restyle(colors: ChartColors): void {
    this.options = { ...this.options, colors };
    this.chart.applyOptions(buildRestyleOptions(colors));
    if (this.cursorDot) this.styleCursorDot(colors);
    if (this.cursorCross) this.styleCursorCross(colors);
    this.overlays.redrawDrawingLayers();
    this.replaceMain(this.options.format);
  }

  /** The view keeps its place in time: while the old series is gone its bars leave the time scale, and the engine keeps
      the logical range over what is left, which puts the view on other bars. */
  private replaceMain(format: PriceFormat): void {
    const type = this.type, keep = this.nav.keptWindow();
    this.overlays.beforeReplaceMain();
    this.removeSeries(this.main);
    this.main = createMainSeries(this.chart, type, this.options.colors, format, this.side);
    this.mainPriceLineColor = "";
    if (this.pricePane !== 0) this.main.moveToPane(this.pricePane);
    this.main.applyOptions({ priceLineVisible: this.overlays.isLastPriceLineVisible(), autoscaleInfoProvider: this.priceScale.mainAutoscale });
    this.overlays.reattachMainLabels();
    this.main.setData(this.allPoints());
    this.syncMainPriceLineColor();
    if (keep) this.nav.restoreWindow(keep);
    this.overlays.afterReplaceMain();
    if (this.type !== "footprint") this.footprintCanvasActive = false;
    else if (this.footprintCanvasActive) this.applyMainFootprintVisibility();
    if (isBaseline(type) && this.bars.time.length) this.main.applyOptions({ baseValue: { type: "price", price: baselineValue(this.bars) } });
  }

  attachMainPrimitive(primitive: ISeriesPrimitive<number>): void { this.overlays.attachMainPrimitive(primitive); }
  detachMainPrimitive(primitive: ISeriesPrimitive<number>): void { this.overlays.detachMainPrimitive(primitive); }

  private applyMainFootprintVisibility(): void {
    if (this.type !== "footprint") return;
    const colors = this.options.colors;
    const clear = colors.clear;
    this.main.applyOptions(this.footprintCanvasActive
      ? { upColor: clear, downColor: clear, borderUpColor: clear, borderDownColor: clear, wickUpColor: clear, wickDownColor: clear }
      : { upColor: colors.up, downColor: colors.down, borderUpColor: colors.borderUp, borderDownColor: colors.borderDown, wickUpColor: colors.wickUp, wickDownColor: colors.wickDown });
  }

  /** Toggle full canvas takeover for Footprint via a single O(1) `applyOptions` call (zero `main.setData()` rebuilds). */
  setFootprintCanvasMode(active: boolean): void {
    const next = this.type === "footprint" && active;
    if (next === this.footprintCanvasActive) return;
    this.footprintCanvasActive = next;
    this.applyMainFootprintVisibility();
    if (this.barColorSources.size) this.main.setData(this.allPoints());
    this.syncMainPriceLineColor();
    this.overlays.updateMainLabels();
  }

  /** Keep the main horizontal last-price line visible when the main candlestick bodies are hidden by Footprint canvas mode.
      Its colour is the feed's newest bar's, which the right-side series window can leave out of the series (the label and
      the countdown read it from there too): the series' own last value would be an older bar while history is on screen. */
  private syncMainPriceLineColor(): void {
    const idx = this.applied - 1;
    let next = "";
    if (this.type === "footprint" && this.footprintCanvasActive && idx >= 0) {
      next = this.bars.close[idx] >= this.bars.open[idx] ? this.options.colors.up : this.options.colors.down;
    }
    if (next !== this.mainPriceLineColor) {
      this.mainPriceLineColor = next;
      this.main.applyOptions({ priceLineColor: next });
    }
  }

  barSpacing(): number { return this.nav.barSpacing(); }
  hasUserInteracted(): boolean { return this.nav.hasUserInteracted(); }
  viewportWidth(): number { return this.nav.viewportWidth(); }
  isAwayFromLatest(): boolean { return this.nav.isAwayFromLatest(); }
  /** Jump to the newest bar: following it keeps the series' right margin at zero, so the window's last row is the newest
      bar and the newest-bar labels are on the series again. */
  anchorToLatest(spacing?: number, interactive?: boolean): void {
    this.nav.anchorToLatest(spacing, interactive);
    // A jump may land outside the axis: rebuild it around the target before the window is placed.
    this.syncAxisToView();
    // The range the engine took is the one to place the window against (a short window may clamp the range).
    const range = this.chart.timeScale().getVisibleLogicalRange();
    if (range) this.placeWindow(range.from, range.to, this.nav.isFollowing());
  }
  ensureMinBarSpacing(minSpacing: number): void { this.nav.ensureMinBarSpacing(minSpacing); }
  restoreNormalBarSpacing(): void { this.nav.restoreNormalBarSpacing(); }

  setFormat(format: PriceFormat): void {
    this.options = { ...this.options, format };
    this.main.applyOptions({ priceFormat: seriesFormat(format) });
  }

  /** Pine `barcolor`: per-indicator colour provider so disposing one indicator never wipes another's bar colours. */
  setBarColors(owner: object, color: ((index: number) => string | null) | null): void {
    if (color === null) {
      if (!this.barColorSources.delete(owner)) return;
    } else {
      this.barColorSources.set(owner, color);
    }
    this.main.setData(this.allPoints());
  }

  /** Bars from `start` drawn again (their colours changed), for the rows the series window holds. */
  repaintBars(start: number): void {
    const last = Math.min(this.applied, this.lastRow) - 1;
    for (let index = Math.max(this.firstRow, start); index <= last; index++) {
      this.main.update(this.point(index), index < last);
    }
  }

  barCount(): number { return this.applied; }

  /** The document's panes, the price pane first: kept even while empty so indexes stay put; a collapsed pane keeps a sliver. */
  layoutPanes(panes: readonly { id: string; height: number; collapsed: boolean }[]): void {
    this.paneIds = panes.map(pane => pane.id);
    while (this.chart.panes().length < panes.length) {
      // A new pane's scales start from the chart's options, where the main scale's mode, inversion and fit also went:
      // TradingView changes those on the main pane only.
      const index = this.chart.addPane(true).paneIndex();
      for (const side of ["left", "right"]) {
        this.chart.priceScale(side, index).applyOptions({
          mode: PriceScaleMode.Normal, invertScale: false, autoScale: true, scaleMargins: SUBPANE_SCALE_MARGINS,
        });
      }
    }
    const price = this.main.getPane();
    // swapPanes accepts newly allocated panes before their first paint.
    if (price.paneIndex() !== this.pricePane) this.chart.swapPanes(price.paneIndex(), this.pricePane);
    while (this.chart.panes().length > panes.length) this.chart.removePane(this.chart.panes().length - 1);
    this.chart.panes().forEach((pane, index) => {
      pane.setPreserveEmptyPane(true);
      pane.setStretchFactor(panes[index].collapsed ? 0.05 : panes[index].height);
      if (index !== this.pricePane) {
        for (const side of ["left", "right"]) {
          this.chart.priceScale(side, index).applyOptions({
            mode: PriceScaleMode.Normal, invertScale: false, autoScale: true, scaleMargins: SUBPANE_SCALE_MARGINS,
          });
        }
      }
    });
    this.schedule(this.observePanes);
  }

  /** The engine's logical index of a global row: the one conversion every layer outside the engine goes through (R3 in
      `docs/design/chart-bounded-axis.md`). */
  toLogical(row: number): number { return logicalOfRow(row, this.originRow); }
  /** The global row an engine logical index addresses. */
  toRow(logical: number): number { return rowOfLogical(logical, this.originRow); }
  /** The x of a global row whether or not the window's series carry it (the engine extrapolates from the axis). */
  xAtRow(row: number): number | null { return this.chart.timeScale().logicalToCoordinate(this.toLogical(row) as Logical); }
  /** The global row nearest an x in the plot area. */
  rowAtX(x: number): number | null {
    const logical = this.chart.timeScale().coordinateToLogical(x);
    return logical === null ? null : Math.round(this.toRow(logical));
  }
  /** A global row clamped to the rows the axis carries (`axisEnd` is exclusive). */
  clampToAxis(row: number): number { return clampToAxis(row, this.originRow, this.axisEnd); }

  /** Whether a global row's time belongs on the axis: a row it carries, or one of the future slots past the newest row.
      Every series write must be on the axis — the engine unions the times of all series into one scale, so a time
      outside it silently pulls the axis back out to that time and the bound stops being a bound (R2). */
  onAxis(row: number): boolean {
    return (row >= this.originRow && row < this.axisEnd) || (row >= this.applied && row < this.applied + FUTURE_AHEAD);
  }

  /** The exclusive end row a projection may write: the window's last row plus `extra` future rows, bounded by the future
      slots the axis carries (past them nothing holds the time). */
  projectionEnd(extra = 0): number { return Math.min(this.lastRow + extra, this.applied + FUTURE_AHEAD); }

  /** A **global row**'s time: the bar's own inside the window, the time map's past it (null past the calendar). The
      parameter is a row, not an engine logical index: every caller converts its logical index with `toRow` first. */
  timeAtRow(row: number): number | null {
    return row >= 0 && row < this.bars.time.length ? this.bars.time[row] : this.timeMap.toTime(row);
  }

  /** A freehand stroke sample as a document point: interpolates the exact fractional logical position using LWC's
      edge mapping (`from - 0.5` to `to + 0.5`) so strokes stay directly under the pointer even when tightly zoomed.
      Brick charts address points by display key instead of continuous bar intervals, so they land on whole bricks. */
  freehandPoint(pane: number, x: number, y: number): Point | null {
    const layer = this.layer(pane);
    if (!layer) return null;
    if (BRICK_CHART_TYPES.has(this.type)) return layer.fromPixel(x, y);
    const time = this.chart.timeScale(), range = time.getVisibleLogicalRange(), width = time.width();
    const price = layer.series.coordinateToPrice(y);
    if (!range || width <= 0 || price === null) return null;
    const logical = (range.from - 0.5) + (x / width) * (range.to - range.from + 1);
    const instant = this.timeMap.toTimeClamped(this.toRow(logical));
    return instant === null ? null : { time: Math.round(instant), price };
  }

  get font(): string { return this.options.colors.font; }
  get colors(): ChartColors { return this.options.colors; }

  // ── drawings, coordinates & overlays ──────────────────────────────────

  attachDrawingLayers(): void { this.overlays.attachDrawingLayers(); }
  layer(pane: number): DrawingLayer | null { return this.overlays.layer(pane); }
  layers(): DrawingLayer[] { return this.overlays.layers(); }
  redrawDrawingLayers(): void { this.overlays.redrawDrawingLayers(); }

  /** The price at a height in the price pane. */
  priceAt(y: number): number | null { return this.main.coordinateToPrice(y); }
  /** The right price scale's width (the "+" sits just inside it). */
  axisWidth(): number { return this.chart.priceScale(this.side).width(); }
  /** Whether a client x is on the main price scale (its right-click menu). */
  onPriceScale(clientX: number): boolean {
    const rect = this.element.getBoundingClientRect(), width = this.axisWidth();
    return this.side === "right" ? clientX >= rect.right - width : clientX <= rect.left + width;
  }
  /** The time of the bar under a pane x (replay picks its start this way). */
  timeAtX(x: number): number | null {
    const logical = this.chart.timeScale().coordinateToLogical(x);
    return logical === null ? null : this.timeAtRow(this.toRow(Math.round(logical)));
  }

  /** Resolve the bar timestamp (ms) at a client point in any chart pane plot area or the bottom time scale.
      Returns null on price scales, pane separators, outside the chart bounds, or when no bars are loaded. */
  timeAtClient(clientX: number, clientY: number): number | null {
    if (this.bars.time.length === 0) return null;
    const hit = this.paneAt(clientX, clientY);
    if (hit) return this.timeAtX(hit.x);
    const timeScale = this.chart.timeScale();
    const plotWidth = timeScale.width();
    const timeHeight = timeScale.height();
    if (plotWidth <= 0 || timeHeight <= 0) return null;
    const rect = this.element.getBoundingClientRect();
    const leftWidth = this.chart.priceScale("left").width();
    const x = clientX - rect.left - leftWidth;
    if (x < 0 || x > plotWidth) return null;
    if (clientY < rect.bottom - timeHeight || clientY > rect.bottom) return null;
    return this.timeAtX(x);
  }

  /** Whether a client point sits on a draggable alert price line in the price pane. */
  hasAlertLineAt(clientX: number, clientY: number): boolean {
    const hit = this.paneAt(clientX, clientY);
    return Boolean(hit && hit.pane === this.pricePane && this.overlays.alertLineNear(hit.y, ALERT_GRAB) !== null);
  }

  paneAt(clientX: number, clientY: number): PaneHit | null {
    const panes = this.chart.panes();
    for (let index = 0; index < panes.length; index++) {
      const hit = this.local(index, clientX, clientY);
      if (hit.y >= 0 && hit.y <= panes[index].getHeight() && hit.x >= 0 && hit.x <= this.chart.timeScale().width()) return hit;
    }
    return null;
  }

  local(pane: number, clientX: number, clientY: number): PaneHit {
    const rect = this.chart.panes()[pane].getHTMLElement()!.getBoundingClientRect();
    return { pane, paneId: this.paneIds[pane], x: clientX - rect.left - this.chart.priceScale("left").width(), y: clientY - rect.top };
  }

  private readonly observePanes = () => {
    this.paneLayout.set(new Map(this.chart.panes().flatMap((pane, index) => {
      const element = pane.getHTMLElement();
      return element ? [[this.paneIds[index], element] as const] : [];
    })));
  };

  setMagnet(on: boolean): void {
    this.chart.applyOptions({ crosshair: { mode: on ? CrosshairMode.MagnetOHLC : CrosshairMode.Normal } });
  }
  setNonNegativePrice(flag: boolean): void { this.priceScale.setNonNegativePrice(flag); }
  setScale(change: { mode?: ScaleMode; auto?: boolean; invert?: boolean; side?: ScaleSide }): void {
    this.priceScale.setScale(change);
    this.overlays.notifyPaint();
  }
  indicatorScale(): string { return this.priceScale.indicatorScale(); }
  measure(series: ISeriesApi<SeriesType, number>): void { this.priceScale.measure(series); }

  /** Every series leaves the chart through here: the labels, drawing layers, and the measured scale know their series. */
  removeSeries(series: ISeriesApi<SeriesType, number>): void {
    this.overlays.forgetSeries(series);
    this.priceScale.forgetSeries(series);
    this.chart.removeSeries(series);
  }

  autoScale(): boolean { return this.priceScale.autoScale(); }
  resetView(interactive?: boolean): void { this.nav.resetView(interactive); this.placeWindowFromView(); }
  onCrosshair(listener: (at: CrosshairAt | null) => void): () => void { return this.nav.onCrosshair(listener); }
  onReadout(listener: (index: number | null) => void): () => void { return this.nav.onReadout(listener); }
  onVisibleRange(listener: (range: LogicalRange | null, interactive: boolean) => void): () => void { return this.nav.onVisibleRange(listener); }
  showCrosshairAt(time: number | null, options?: CrosshairShowOptions): void { this.nav.showCrosshairAt(time, options); }
  visibleRange(): LogicalRange | null { return this.nav.visibleRange(); }
  /** The visible rows as global rows; `visibleRange()` stays the raw logical range the engine reports (engine-internal). */
  visibleBars(): { from: number; to: number; following: boolean; rightMargin: number } | null { return this.nav.visibleBars(); }
  barTimes(): readonly number[] { return this.bars.time; }
  showTimes(from: number, to: number): void { this.nav.showTimes(from, to); this.placeFromTimes(); }
  syncDateRange(from: number, to: number): void { this.nav.syncDateRange(from, to); this.syncAxisToView(); }
  centerOn(time: number, interactive = true): boolean {
    const placed = this.nav.centerOn(time, interactive);
    this.placeFromTimes();
    return placed;
  }
  syncCenterOn(time: number): boolean {
    const placed = this.nav.syncCenterOn(time);
    this.syncAxisToView();
    return placed;
  }
  /** Chart settings › Wheel zoom sensitivity: how fast the wheel zooms (1.0 is the standard speed). */
  setWheelZoom(value: number): void { this.nav.setWheelZoom(value); }
  setAlertLines(lines: AlertLine[]): void { this.overlays.setAlertLines(lines); this.alertDrag.linesChanged(); }
  /** Whether the pointer may drag alert lines: off while a drawing tool is armed and owns the pointer. */
  setAlertEditing(enabled: boolean): void { this.alertDrag.setEditing(enabled); }
  /** The cursor style chosen in the drawing toolbar's cursor menu (lines/labels, OS pointer hiding, pointer dot). */
  setCursorMode(mode: CursorMode): void {
    const normalized = cursorModeOf(mode);
    this.cursorMode = normalized;
    const visibility = crosshairVisibilityFor(normalized);
    this.nav?.setCursorMode(normalized);
    if (typeof this.element?.setAttribute === "function") {
      if (visibility.hidesPointer) this.element.setAttribute("data-cursor-mode", normalized);
      else this.element.removeAttribute("data-cursor-mode");
    }
    this.syncCursorDot();
    this.syncCursorCross();
  }
  /** A drawing tool, the eraser or a marquee owns the pointer: hide the Dot-mode pointer dot. */
  setPointerDotSuppressed(suppressed: boolean): void {
    if (this.dotSuppressed === suppressed) return;
    this.dotSuppressed = suppressed;
    this.syncCursorDot();
    this.syncCursorCross();
  }
  private styleCursorDot(colors: ChartColors): void {
    if (!this.cursorDot) return;
    this.cursorDot.style.background = colors.crosshair;
    this.cursorDot.style.boxShadow = `0 0 0 1px ${colors.background}`;
  }
  private styleCursorCross(colors: ChartColors): void {
    if (!this.cursorCross) return;
    this.cursorCross.style.color = colors.crosshair;
    this.cursorCross.style.filter = `drop-shadow(0 0 1.5px ${colors.background}) drop-shadow(0 0 1.5px ${colors.background})`;
  }
  private attachCursorDot(): void {
    if (typeof document === "undefined" || typeof document.createElement !== "function" || typeof this.element?.appendChild !== "function") return;
    const dot = document.createElement("div");
    dot.className = "chart-cursor-dot";
    dot.setAttribute("aria-hidden", "true");
    dot.style.display = "none";
    this.cursorDot = dot;
    this.styleCursorDot(this.options.colors);
    this.element.appendChild(dot);
    const cross = document.createElement("div");
    cross.className = "chart-cursor-cross";
    cross.setAttribute("aria-hidden", "true");
    cross.style.display = "none";
    this.cursorCross = cross;
    this.styleCursorCross(this.options.colors);
    this.element.appendChild(cross);
    this.stopCrosshairCentre = this.nav.onCrosshair(at => this.onCrosshairCentre(at));
    this.element.addEventListener("pointermove", this.onCursorPointerMove);
    this.element.addEventListener("pointerleave", this.onCursorPointerLeave);
  }
  private detachCursorDot(): void {
    this.stopCrosshairCentre?.();
    this.stopCrosshairCentre = null;
    this.crossPoint = null;
    if (this.cursorDot) {
      this.element.removeEventListener("pointermove", this.onCursorPointerMove);
      this.element.removeEventListener("pointerleave", this.onCursorPointerLeave);
      this.cursorDot.remove?.();
      this.cursorDot = null;
    }
    if (this.cursorCross) {
      this.cursorCross.remove?.();
      this.cursorCross = null;
    }
  }
  private syncCursorDot(): void {
    if (!this.cursorDot) return;
    const show = crosshairVisibilityFor(this.cursorMode).dot && !this.dotSuppressed && this.pointerPosition !== null;
    if (!show) { this.cursorDot.style.display = "none"; return; }
    const point = this.pointerPosition!;
    this.cursorDot.style.display = "block";
    this.cursorDot.style.transform = `translate3d(${point.x}px, ${point.y}px, 0)`;
  }
  private readonly onCursorPointerMove = (event: PointerEvent): void => {
    if (this.cursorMode !== "dot" || this.dotSuppressed || !this.paneAt(event.clientX, event.clientY) || typeof this.element?.getBoundingClientRect !== "function") {
      this.pointerPosition = null;
      this.syncCursorDot();
      return;
    }
    const rect = this.element.getBoundingClientRect();
    this.pointerPosition = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    this.syncCursorDot();
  };
  private readonly onCursorPointerLeave = (): void => {
    this.pointerPosition = null;
    this.syncCursorDot();
  };
  private syncCursorCross(): void {
    if (!this.cursorCross) return;
    const show = crosshairVisibilityFor(this.cursorMode).centerCross && !this.dotSuppressed && this.crossPoint !== null;
    if (!show) { this.cursorCross.style.display = "none"; return; }
    const point = this.crossPoint!;
    this.cursorCross.style.display = "block";
    this.cursorCross.style.transform = `translate3d(${Math.round(point.x)}px, ${Math.round(point.y)}px, 0)`;
  }
  /** The solid centre cross follows the pointer crosshair's intersection (the snapped lines, not the raw pointer):
      the event's point is plot-relative x within its pane and pane-relative y, converted to element coordinates
      the way `local` places a client point. A synced (non-pointer) crosshair or leaving the panes hides it. */
  private onCrosshairCentre(at: CrosshairAt | null): void {
    if (!at?.fromPointer) {
      this.crossPoint = null;
      this.syncCursorCross();
      return;
    }
    const paneElement = this.chart.panes()[at.paneIndex]?.getHTMLElement();
    if (!paneElement?.getBoundingClientRect || typeof this.element?.getBoundingClientRect !== "function") {
      this.crossPoint = null;
      this.syncCursorCross();
      return;
    }
    const elementRect = this.element.getBoundingClientRect();
    const paneRect = paneElement.getBoundingClientRect();
    const leftWidth = this.chart.priceScale("left").width();
    this.crossPoint = {
      x: paneRect.left - elementRect.left + leftWidth + at.x,
      y: paneRect.top - elementRect.top + at.y,
    };
    this.syncCursorCross();
  }
  /** Whether this view's alert-drag controller currently owns the chart cursor. */
  alertLineOwnsCursor(): boolean { return this.alertDrag.ownsCursor(); }
  /** Where each alert line is in the price pane (its y), for the settings button beside its price label. */
  alertLinePositions(): { key: string; alertId: string; y: number | null }[] { return this.overlays.alertLinePositions(); }
  /** Subscribe to main-pane paint/scale/resize events that can move alert line buttons. */
  onAlertLayout(listener: () => void): () => void { return this.overlays.onPaint(listener); }
  setAlertLook(look: AlertLook): void { this.overlays.setAlertLook(look); }
  setLastPrice(label: boolean, line: boolean): void { this.overlays.setLastPrice(label, line); }
  /** Draw the start-of-history edge (dashed line + "no earlier bars" pill) at the first loaded bar. */
  setHistoryStart(visible: boolean): void { this.overlays.setHistoryStart(visible); }
  setCountdown(closeTime: number | null): void { this.overlays.setCountdown(closeTime); }
  screenshot(): HTMLCanvasElement { return this.chart.takeScreenshot(true); }

  /** Run a task on the next frame, once however often it is asked for. */
  schedule(task: () => void): void {
    this.frameTasks.add(task);
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      const tasks = [...this.frameTasks];
      this.frameTasks.clear();
      for (const run of tasks) run();
    });
  }
}
