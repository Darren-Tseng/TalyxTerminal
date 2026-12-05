import { t } from "../i18n";
/* One chart on Lightweight Charts. This folder is the only code that touches the engine.
   - Times are real UTC seconds everywhere; the display zone lives in the horizontal scale.
   - The view reads the bars it is given in place: appends and the forming bar are applied at most once per frame.
   - The engine's visible series hold only a window of the bars around the view (from `firstRow`); the bars before it
     stay on the time scale as whitespace, so logical indexes are bar indexes everywhere. Lightweight Charts walks every
     row of a series on each paint after a data change, so 8 live charts of 10,000 bars would cost ~100 ms a tick.
   - Following the newest bar and the wheel zoom anchored at the pointer are done here (the engine anchors zoom at the
     cursor and stops following once the right end is whitespace, engine spike pitfalls 5 and 6). */
import {
  createChartEx, createTextWatermark, CrosshairMode, PriceScaleMode, LineSeries, LineStyle,
  type ITextWatermarkPluginApi, type IPriceLine, type AutoscaleInfo,
  type IChartApiBase, type ISeriesApi, type SeriesType, type LogicalRange, type MouseEventParams, type DeepPartial, type ChartOptionsImpl,
} from "lightweight-charts";
import type { Bars } from "./bars";
import { ZonedTimeScale, type TimeScaleZone } from "./timeScale";
import { TimeMap, upperBound, type FutureBars } from "./timeMap";
import { baselineValue, BRICK_CHART_TYPES, createMainSeries, isBaseline, mainPoint, type ChartType, type MainSeries } from "./mainSeries";
import { ScaleUnit, seriesFormat, type PriceFormat } from "./precision";
import type { ChartColors } from "./theme";
import { tokenValue } from "@talyx/sdk";
import { DrawingLayer } from "./drawingLayer";
import { countdownText } from "./countdown";
import { PriceLabels, lastValueLabel, type PriceLabel, type SeriesLabels } from "./priceLabels";
import { PaneLayout, type PaneRect } from "./paneLayout";
import type { DrawingSurface, PaneHit } from "../drawings/controller";
import type { GeometryBar, Point } from "../drawings/types";
import { anchoredRange, clampWheelZoom, wheelZoomFactor } from "./wheelZoom";
import type { AlertLine } from "./alertLines";

export type ScaleMode = "regular" | "log" | "percent" | "indexed";
export type ScaleSide = "left" | "right";
/** In Percent and Indexed to 100 the price pane's indicator outputs go on this overlay scale, drawn in prices with the
    main scale's mapping, so they are measured from the main series' value as on TradingView (Lightweight Charts measures
    every series from its own first value). Comparisons stay on the main scale, measured from their own. */
export const MEASURED_SCALE = "measured";
export interface AlertLook { color?: string; width?: number; style?: "solid" | "dashed" | "dotted" }
const ALERT_STYLES = { solid: LineStyle.Solid, dashed: LineStyle.Dashed, dotted: LineStyle.Dotted } as const;
const MODES: Record<ScaleMode, PriceScaleMode> = { regular: PriceScaleMode.Normal, log: PriceScaleMode.Logarithmic, percent: PriceScaleMode.Percentage, indexed: PriceScaleMode.IndexedTo100 };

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
  /** The wheel's zoom speed against the standard one (Chart's setting wheelZoomSensitivity; 0.7 when left out). */
  wheelZoom?: number;
  /** An alert line was dragged to a new price; the chart's owner submits it (binding.ts). The line itself is already there. */
  onAlertMoved?(alertId: string, price: number): void;
  /** Whether alert lines can be dragged. Off while a drawing tool is armed: the tool takes the pointer (binding.ts). */
  alertEditing?: boolean;
}

export interface CrosshairAt { index: number | null; time: number | null; x: number; y: number; paneIndex: number; fromPointer: boolean }

/** Future whitespace kept ahead of the newest bar so the crosshair and ticks reach into the future. */
const FUTURE_AHEAD = 500;
/** Empty bars right of the newest one (TradingView's right margin). */
const RIGHT_MARGIN = 10;

/** Where the view is, kept across a new window: following the newest bar (`right` bars of margin), else from a time. */
type TimeWindow = { following: boolean; right: number; width: number; from: number | null };
/** Bars the series hold to the left of the view: at least this many, or the view's own width when wider. The window
    moves when the view comes within one margin of its start or is more than four margins past it. */
const WINDOW_MARGIN = 1000;
/** How near an alert line's own y the pointer grabs it. */
const ALERT_GRAB = 4;

/** An alert line being dragged: the line and its price line, the price it was grabbed at, and how far the pointer was
    from that price (so the line stays where it was grabbed rather than jumping under the pointer). */
type AlertDrag = { pointerId: number; key: string; alertId: string; line: AlertLine; priceLine: IPriceLine; original: number; price: number; offset: number; cursor: string };

/** One observer sizes every chart, on the next frame: resizing a canvas inside the observer's callback (the engine's
    own autoSize) changes layout under it and the browser reports a resize loop. */
const sizing = new Map<Element, ChartView>();
let sizes = new Map<ChartView, { width: number; height: number }>();
let sizeFrame = 0;
let resizer: ResizeObserver | null = null;
function observeSize(element: Element, view: ChartView): void {
  resizer ??= new ResizeObserver(entries => {
    for (const entry of entries) { const owner = sizing.get(entry.target); if (owner) sizes.set(owner, entry.contentRect); }
    if (sizeFrame) return;
    sizeFrame = requestAnimationFrame(() => {
      sizeFrame = 0;
      const due = sizes; sizes = new Map();
      for (const [owner, size] of due) owner.resize(Math.floor(size.width), Math.floor(size.height));
    });
  });
  sizing.set(element, view);
  resizer.observe(element);
}
function unobserveSize(element: Element, view: ChartView): void {
  sizing.delete(element); sizes.delete(view);
  resizer?.unobserve(element);
}

export class ChartView implements DrawingSurface {
  readonly chart: IChartApiBase<number>;
  readonly scale: ZonedTimeScale;
  main: MainSeries;
  private readonly units = new Map<string, ScaleUnit>();
  private readonly whitespace: ISeriesApi<"Line", number>;
  private bars: Bars;
  private future: FutureBars = { kind: "continuous", step: 60_000 };
  timeMap: TimeMap;
  private type: ChartType;
  private readonly barColorSources = new Map<object, (index: number) => string | null>();
  private applied = 0;
  /** First bar index the visible series hold; earlier bars are whitespace on the time scale. */
  firstRow = 0;
  private readonly windowListeners = new Set<() => void>();
  private frame = 0;
  private futureFrom = Number.NaN;
  private readonly frameTasks = new Set<() => void>();
  private readonly crosshairListeners = new Set<(at: CrosshairAt | null) => void>();
  private readonly readoutListeners = new Set<(index: number | null) => void>();
  private readonly rangeListeners = new Set<(range: LogicalRange | null, interactive: boolean) => void>();
  /** A new window is being put on the scale. Lightweight Charts moves the scale at its next paint, so until then the
      ranges it reports are old indexes over the new bars: they are not the user's and are not passed on, and a window
      that comes meanwhile takes the place asked for (`keep`, or the newest bar), not the one shown. */
  private placing: { keep: TimeWindow | null; frame: number } | null = null;
  /** Async suppression for programmatic range changes (multi-chart sync, resize, shift, restore) so deferred rAF
      callbacks from Lightweight Charts never echo back to other charts. */
  private syncSuppressed = false;
  private syncSuppressFrame = 0;
  private userDriven = false;
  private drawingLayers: { layer: DrawingLayer; host: ISeriesApi<SeriesType, number> | null }[] = [];
  private paneIds: string[] = ["price"];
  get pricePane(): number { return this.paneIds.indexOf("price"); }
  private readonly paneLayout: PaneLayout;
  private geometry: { count: number; close: number; bars: GeometryBar[] } | null = null;
  /** Every label on the price scales; the main series' labels are its last price with the countdown, and the alert lines. */
  readonly labels: PriceLabels;
  private mainLabels: SeriesLabels;
  private closeTime: number | null = null;
  private watermark: ITextWatermarkPluginApi<number> | null = null;
  private watermarkText: string | null = null;
  private lastPrice = { label: true, line: true };
  /** The side of the price scale the main series and the price pane's indicators are on. */
  side: ScaleSide = "right";
  /** Value of one price unit for position readouts, when the instrument says it. */
  pointValue: number | null = null;
  /** The wheel's zoom speed against the standard one; only the wheel zoom reads it (not pinch or axis drags). */
  private wheelZoom: number;

  constructor(readonly element: HTMLElement, private options: ChartViewOptions, bars: Bars) {
    this.wheelZoom = clampWheelZoom(options.wheelZoom);
    this.alertEditing = options.alertEditing ?? true;
    this.paneLayout = new PaneLayout(element, tops => this.options.panePositions?.(tops));
    const { colors } = options;
    this.scale = new ZonedTimeScale(options.zone);
    this.chart = createChartEx<number, ZonedTimeScale>(element, this.scale, {
      width: element.clientWidth, height: element.clientHeight,
      layout: {
        background: { color: colors.background }, textColor: colors.text, fontSize: colors.fontSize, fontFamily: tokenValue("--tx-font"), attributionLogo: false,
        panes: { separatorColor: colors.separator, separatorHoverColor: colors.separator, enableResize: true },
      },
      grid: { vertLines: { color: colors.vertGrid }, horzLines: { color: colors.horzGrid } },
      crosshair: {
        mode: options.magnet ? CrosshairMode.MagnetOHLC : CrosshairMode.Normal,
        vertLine: { color: colors.crosshair, labelBackgroundColor: colors.crosshairLabel, style: 2, width: 1 },
        horzLine: { color: colors.crosshair, labelBackgroundColor: colors.crosshairLabel, style: 2, width: 1 },
      },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.1, bottom: 0.08 } },
      leftPriceScale: { borderVisible: false },
      timeScale: { borderVisible: false, rightOffset: options.snapshot ? 0 : RIGHT_MARGIN, minBarSpacing: 0.05,
        enableConflation: false, shiftVisibleRangeOnNewBar: false, fixLeftEdge: true,
        fixRightEdge: !!options.snapshot, lockVisibleTimeRangeOnResize: !!options.snapshot },
      kineticScroll: { mouse: true, touch: true },
      handleScale: { mouseWheel: false, pinch: true, axisPressedMouseMove: true, axisDoubleClickReset: true },
      handleScroll: { mouseWheel: false, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: true },
    } as DeepPartial<ChartOptionsImpl<number>>);
    // Half the widest time label ("00:00"): a label whose half would pass an end of the axis is left out.
    const measure = document.createElement("canvas").getContext("2d")!;
    measure.font = `${colors.fontSize}px ${colors.font}`;
    const half = measure.measureText("00:00").width / 2;
    this.scale.fits = time => {
      const x = this.chart.timeScale().timeToCoordinate(time);
      return x === null || (x - half >= 0 && x + half <= this.chart.timeScale().width());
    };
    this.type = options.type;
    this.bars = bars;
    if (options.future) this.future = options.future;
    this.timeMap = new TimeMap(bars, this.future);
    this.main = createMainSeries(this.chart, this.type, colors, options.format, this.side);
    this.labels = new PriceLabels(colors.fontSize, colors.font, {
      visibleFrom: () => this.chart.timeScale().getVisibleLogicalRange()?.from ?? null,
      side: () => this.side,
      measure: series => series.options().priceScaleId === MEASURED_SCALE ? this.main : series,
    });
    this.main.applyOptions({ autoscaleInfoProvider: this.mainAutoscale });
    this.mainLabels = this.labels.attach(this.main, this.mainLabelsOf, true);
    // On a scale of its own: a price scale formats its labels with its first series, and this one must never be that.
    this.whitespace = this.chart.addSeries(LineSeries, { visible: false, lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false, autoscaleInfoProvider: () => null, priceScaleId: "whitespace" });
    this.chart.panes()[0].setStretchFactor(3);
    this.chart.subscribeCrosshairMove(this.crosshair);
    this.chart.timeScale().subscribeVisibleLogicalRangeChange(this.range);
    this.chart.timeScale().subscribeVisibleLogicalRangeChange(this.followWindow);
    element.addEventListener("wheel", this.wheel, { capture: true, passive: false });
    element.addEventListener("pointerdown", this.markUserDriven, { capture: true, passive: true });
    element.addEventListener("touchstart", this.markUserDriven, { capture: true, passive: true });
    element.addEventListener("dblclick", this.markUserDriven, { capture: true, passive: true });
    element.addEventListener("pointerdown", this.alertPointerDown, { capture: true });
    element.addEventListener("pointermove", this.alertPointerMove, { capture: true, passive: false });
    element.addEventListener("pointerup", this.alertPointerUp, { capture: true });
    element.addEventListener("pointercancel", this.alertPointerCancel, { capture: true });
    element.addEventListener("lostpointercapture", this.alertPointerCancel, { capture: true });
    element.addEventListener("mousedown", this.alertMouseDown, true);
    element.addEventListener("keydown", this.alertKey, true);
    observeSize(element, this);
    element.tabIndex = -1;
    element.style.outline = "none";
    this.setBars(bars, options.box);
    this.attachDrawingLayers();
  }

  dispose(): void {
    this.paneLayout.dispose();
    cancelAnimationFrame(this.frame);
    if (this.placing) cancelAnimationFrame(this.placing.frame);
    if (this.syncSuppressFrame) cancelAnimationFrame(this.syncSuppressFrame);
    unobserveSize(this.element, this);
    this.element.removeEventListener("wheel", this.wheel, { capture: true });
    this.element.removeEventListener("pointerdown", this.markUserDriven, { capture: true });
    this.element.removeEventListener("touchstart", this.markUserDriven, { capture: true });
    this.element.removeEventListener("dblclick", this.markUserDriven, { capture: true });
    this.element.removeEventListener("pointerdown", this.alertPointerDown, { capture: true });
    this.element.removeEventListener("pointermove", this.alertPointerMove, { capture: true });
    this.element.removeEventListener("pointerup", this.alertPointerUp, { capture: true });
    this.element.removeEventListener("pointercancel", this.alertPointerCancel, { capture: true });
    this.element.removeEventListener("lostpointercapture", this.alertPointerCancel, { capture: true });
    this.element.removeEventListener("mousedown", this.alertMouseDown, true);
    this.element.removeEventListener("keydown", this.alertKey, true);
    if (this.alertDrag) this.endAlertDrag("gone");
    this.chart.unsubscribeCrosshairMove(this.crosshair);
    this.chart.timeScale().unsubscribeVisibleLogicalRangeChange(this.range);
    this.chart.timeScale().unsubscribeVisibleLogicalRangeChange(this.followWindow);
    this.chart.remove();
  }

  // ── data ──────────────────────────────────────────────────────────────

  /** A whole new window of bars (open, replace, scrolled back) and their box. The view keeps its place in time. */
  setBars(bars: Bars, box: number | null): void {
    const keep = this.keptWindow();
    if (this.placing) cancelAnimationFrame(this.placing.frame);
    // An empty window (another series loading) has no place of its own: the next one opens at the newest bar.
    const placing = { keep: bars.time.length ? keep : null, frame: 0 };
    this.placing = placing;
    this.bars = bars;
    this.options = { ...this.options, box };
    this.timeMap = new TimeMap(bars, this.future);
    const last = bars.time.length - 1;
    const from = !keep ? last - 200 : keep.following || keep.from === null ? last - keep.right - keep.width : this.timeMap.toLogical(keep.from) ?? 0;
    this.firstRow = Math.max(0, Math.floor(from - Math.max(WINDOW_MARGIN, keep?.width ?? 0) * 2));
    this.applied = bars.time.length;
    this.main.setData(this.allPoints());
    if (isBaseline(this.type) && bars.time.length) this.main.applyOptions({ baseValue: { type: "price", price: baselineValue(bars) } });
    this.futureFrom = Number.NaN;
    this.extendFuture();
    // The first bars of a window open at the newest bar; later windows keep the user's place in time. Not animated: a
    // window that comes during the animation would take its passing place for the user's.
    if (keep) this.restoreWindow(keep);
    else if (bars.time.length) this.chart.timeScale().scrollToPosition(RIGHT_MARGIN, false);
    // Lightweight Charts asked for its paint during the calls above, so this frame comes after it.
    placing.frame = requestAnimationFrame(() => {
      this.placing = null;
      const range = this.chart.timeScale().getVisibleLogicalRange();
      for (const listener of this.rangeListeners) listener(range, false);
    });
  }

  /** The bars object grew or its last bar changed in place; drawn on the next frame. */
  barsChanged(): void { this.schedule(this.flushBars); }

  /** What follows the loaded bars (Market's bar times, or a fixed step). */
  setFuture(future: FutureBars): void {
    this.future = future;
    this.timeMap = new TimeMap(this.bars, future);
    this.futureFrom = Number.NaN;
    this.extendFuture();
  }

  fitSnapshot(): void {
    if (this.bars.time.length === 0) return;
    const scale = this.chart.timeScale();
    scale.applyOptions({ minBarSpacing: Math.min(0.05, Math.max(1, this.element.clientWidth / 2) / this.bars.time.length) });
    scale.fitContent();
  }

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
    const color = this.barColorSources.size ? this.barColorAt(index) : null;
    return color ? { ...point, color, wickColor: color, borderColor: color } : point;
  }

  /** The series' points are the applied rows: bars that came since are the next flush's (setting them here would put
      the series ahead of what the flush updates from). */
  private allPoints() { const points = []; for (let index = this.firstRow; index < this.applied; index++) points.push(this.point(index)); return points; }

  /** The unit the series on this series' price scale share (precision.ts). */
  scaleUnit(series: ISeriesApi<SeriesType, number>): ScaleUnit {
    const key = `${series.getPane().paneIndex()}/${series.options().priceScaleId}`;
    let unit = this.units.get(key);
    if (!unit) { unit = new ScaleUnit(); this.units.set(key, unit); }
    return unit;
  }

  /** The series window follows the view (see the header): set again from a new first row, the indicators with it. */
  private readonly followWindow = (range: LogicalRange | null) => {
    if (!range || this.applied === 0) return;
    const margin = Math.max(WINDOW_MARGIN, range.to - range.from), ahead = range.from - this.firstRow;
    if ((ahead >= margin || this.firstRow === 0) && ahead <= 4 * margin) return;
    this.schedule(this.moveWindow);
  };

  private readonly moveWindow = () => {
    const range = this.chart.timeScale().getVisibleLogicalRange();
    if (!range) return;
    const first = Math.max(0, Math.floor(range.from - 2 * Math.max(WINDOW_MARGIN, range.to - range.from)));
    if (first === this.firstRow) return;
    // Every time stays on the scale throughout (else the view would slide): the whitespace grows before the series give
    // up their first rows, and shrinks after they took them.
    const grow = first > this.firstRow;
    this.firstRow = first;
    const whitespace = () => { this.futureFrom = Number.NaN; this.extendFuture(); };
    if (grow) whitespace();
    this.main.setData(this.allPoints());
    for (const listener of this.windowListeners) listener();
    if (!grow) whitespace();
  };

  /** The series window moved: series that follow the bars set their data again from `firstRow`. */
  onWindow(listener: () => void): () => void { this.windowListeners.add(listener); return () => this.windowListeners.delete(listener); }

  private readonly flushBars = () => {
    const bars = this.bars, count = bars.time.length;
    if (count === 0) return;
    // More than the forming bar and the next: the rest of a window sent in pieces (a replace of its first rows, then
    // appends), or bars missed while the source was away. Set as one window, which keeps the place the replace asked for.
    if (count - this.applied > 1) {
      this.setBars(bars, this.options.box);
      for (const listener of this.windowListeners) listener();
      return;
    }
    const following = this.isFollowing();
    const before = this.applied;
    for (let index = Math.max(this.firstRow, this.applied - 1); index < count; index++) this.main.update(this.point(index));
    this.applied = count;
    if (count > before) {
      this.extendFuture();
      if (following) this.shift(count - before);
    }
  };

  /** Whitespace over the bars before the window and the next future bar times; rebuilt from the newest bar so stale
      points never add positions. */
  private extendFuture(): void {
    const last = this.bars.time[this.bars.time.length - 1];
    if (last === undefined || last === this.futureFrom) return;
    this.futureFrom = last;
    const times: { time: number }[] = [];
    for (let index = 0; index < this.firstRow; index++) times.push({ time: this.bars.time[index] });
    if (!this.options.snapshot && !BRICK_CHART_TYPES.has(this.type)) {
      if (this.future.kind === "continuous") for (let step = 1; step <= FUTURE_AHEAD; step++) times.push({ time: last + step * this.future.step });
      else for (let index = upperBound(this.future.open, last), end = times.length + FUTURE_AHEAD; index < this.future.open.length && times.length < end; index++) times.push({ time: this.future.open[index] });
    }
    this.whitespace.setData(times);
  }

  private isFollowing(): boolean {
    const range = this.chart.timeScale().getVisibleLogicalRange();
    return range !== null && range.to >= this.applied - 1;
  }

  private shift(bars: number): void {
    const range = this.chart.timeScale().getVisibleLogicalRange();
    if (!range) return;
    this.suppressRangeSync();
    this.chart.timeScale().setVisibleLogicalRange({ from: range.from + bars, to: range.to + bars });
  }

  /** Resize called by the shared ResizeObserver; does not broadcast range changes to other charts. */
  resize(width: number, height: number): void {
    this.suppressRangeSync();
    this.chart.resize(width, height);
  }

  private suppressRangeSync(): void {
    this.syncSuppressed = true;
    this.userDriven = false;
    if (this.syncSuppressFrame) cancelAnimationFrame(this.syncSuppressFrame);
    // Two rAFs cover both the engine's deferred paint and any fixLeftEdge clamp that follows it.
    this.syncSuppressFrame = requestAnimationFrame(() => {
      this.syncSuppressFrame = requestAnimationFrame(() => {
        this.syncSuppressFrame = 0;
        this.syncSuppressed = false;
      });
    });
  }

  private readonly markUserDriven = () => {
    this.userDriven = true;
    if (this.syncSuppressFrame) {
      cancelAnimationFrame(this.syncSuppressFrame);
      this.syncSuppressFrame = 0;
    }
    this.syncSuppressed = false;
  };

  /** The place to keep across a change of the series: the one a window being placed asked for, else the view's. */
  private keptWindow(): TimeWindow | null {
    return this.placing ? this.placing.keep : this.applied > 0 ? this.timeWindow() : null;
  }

  private timeWindow(): TimeWindow | null {
    const range = this.chart.timeScale().getVisibleLogicalRange();
    if (!range) return null;
    const right = this.applied - 1 - range.to;
    return { following: this.isFollowing(), right, width: range.to - range.from, from: this.timeMap.toTime(range.from) };
  }

  private restoreWindow(keep: TimeWindow): void {
    const last = this.bars.time.length - 1;
    const from = keep.following || keep.from === null ? last - keep.right - keep.width : this.timeMap.toLogical(keep.from);
    if (from === null) return;
    this.suppressRangeSync();
    this.chart.timeScale().setVisibleLogicalRange({ from, to: from + keep.width });
  }

  // ── look ──────────────────────────────────────────────────────────────

  setType(type: ChartType, format: PriceFormat): void {
    if (type === this.type) return;
    const brickChanged = BRICK_CHART_TYPES.has(type) !== BRICK_CHART_TYPES.has(this.type);
    this.type = type;
    this.replaceMain(format);
    if (brickChanged) {
      this.futureFrom = Number.NaN;
      this.extendFuture();
    }
  }

  /** Chart settings › Symbol and Canvas, or global theme, changed colours: canvas, scales, panes, crosshair,
      watermark, drawing layers and the main series all update in place while keeping the visible range. */
  restyle(colors: ChartColors): void {
    this.options = { ...this.options, colors };
    this.chart.applyOptions({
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
    });
    if (this.watermarkText !== null) this.setWatermark(this.watermarkText);
    for (const entry of this.drawingLayers) entry.layer.redraw();
    this.replaceMain(this.options.format);
  }

  /** The view keeps its place in time: while the old series is gone its bars leave the time scale, and the engine keeps
      the logical range over what is left, which puts the view on other bars. */
  private replaceMain(format: PriceFormat): void {
    const type = this.type, keep = this.keptWindow();
    const drawing = this.drawingLayers[this.pricePane];
    drawing?.host?.detachPrimitive(drawing.layer);
    if (drawing) drawing.host = null;
    this.removeSeries(this.main);
    this.main = createMainSeries(this.chart, type, this.options.colors, format, this.side);
    if (this.pricePane !== 0) this.main.moveToPane(this.pricePane);
    this.main.applyOptions({ priceLineVisible: this.lastPrice.line, autoscaleInfoProvider: this.mainAutoscale });
    this.mainLabels = this.labels.attach(this.main, this.mainLabelsOf, true);
    this.main.setData(this.allPoints());
    if (keep) this.restoreWindow(keep);
    // Price lines went with the old series.
    this.alertPriceLines = [];
    this.setAlertLines(this.alertLines);
    this.attachDrawingLayers();
    if (isBaseline(type) && this.bars.time.length) this.main.applyOptions({ baseValue: { type: "price", price: baselineValue(this.bars) } });
  }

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

  /** Bars from `start` drawn again (their colours changed). */
  repaintBars(start: number): void {
    for (let index = Math.max(this.firstRow, start); index < this.applied; index++) this.main.update(this.point(index));
  }

  barCount(): number { return this.applied; }

  /** The document's panes, the price pane first: kept even while empty so indexes stay put; a collapsed pane keeps a sliver. */
  layoutPanes(panes: readonly { id: string; height: number; collapsed: boolean }[]): void {
    this.paneIds = panes.map(pane => pane.id);
    while (this.chart.panes().length < panes.length) {
      // A new pane's scales start from the chart's options, where the main scale's mode, inversion and fit also went:
      // TradingView changes those on the main pane only.
      const index = this.chart.addPane(true).paneIndex();
      for (const side of ["left", "right"]) this.chart.priceScale(side, index).applyOptions({ mode: PriceScaleMode.Normal, invertScale: false, autoScale: true });
    }
    const price = this.main.getPane();
    // swapPanes accepts newly allocated panes before their first paint.
    if (price.paneIndex() !== this.pricePane) this.chart.swapPanes(price.paneIndex(), this.pricePane);
    while (this.chart.panes().length > panes.length) this.chart.removePane(this.chart.panes().length - 1);
    this.chart.panes().forEach((pane, index) => { pane.setPreserveEmptyPane(true); pane.setStretchFactor(panes[index].collapsed ? 0.05 : panes[index].height); });
    this.schedule(this.observePanes);
  }

  /** A logical position's time: the bar's own inside the window, the time map's past it (null past the calendar). */
  timeAtLogical(logical: number): number | null {
    return logical >= 0 && logical < this.bars.time.length ? this.bars.time[logical] : this.timeMap.toTime(logical);
  }

  get font(): string { return this.options.colors.font; }
  get colors(): ChartColors { return this.options.colors; }

  // ── drawings ──────────────────────────────────────────────────────────

  /** One drawing layer per pane, on the price series or the first series of an indicator pane; call after panes change. */
  attachDrawingLayers(): void {
    const panes = this.chart.panes();
    while (this.drawingLayers.length < panes.length) this.drawingLayers.push({ layer: this.newLayer(), host: null });
    while (this.drawingLayers.length > panes.length) { const gone = this.drawingLayers.pop()!; gone.host?.detachPrimitive(gone.layer); }
    panes.forEach((pane, index) => {
      const entry = this.drawingLayers[index];
      const host = index === this.pricePane ? this.main : pane.getSeries().find(series => series !== this.whitespace) ?? null;
      if (host === entry.host) return;
      entry.host?.detachPrimitive(entry.layer);
      host?.attachPrimitive(entry.layer);
      entry.host = host;
    });
  }

  private newLayer(): DrawingLayer {
    const view = this;
    return new DrawingLayer({
      timeMap: () => this.timeMap, geometryBars: () => this.geometryBars(), get colors() { return view.options.colors; },
      formatTime: time => this.scale.formatHorzItem(this.scale.convertHorzItemToInternal(time)),
      formatPrice: price => this.labels.formatValue(this.main, price),
      get pointValue() { return view.pointValue; },
    });
  }

  /** Bars as objects for drawings that read them; rebuilt only when the bars changed. */
  private geometryBars(): GeometryBar[] {
    const bars = this.bars, count = bars.time.length, close = bars.close[count - 1];
    if (this.geometry && this.geometry.count === count && this.geometry.close === close) return this.geometry.bars;
    const list = bars.time.map((time, index) => ({ time, open: bars.open[index], high: bars.high[index], low: bars.low[index], close: bars.close[index], volume: bars.volume[index] }));
    this.geometry = { count, close, bars: list };
    return list;
  }

  layer(pane: number): DrawingLayer | null { return this.drawingLayers[pane]?.host ? this.drawingLayers[pane].layer : null; }
  layers(): DrawingLayer[] { return this.drawingLayers.filter(entry => entry.host).map(entry => entry.layer); }

  /** A freehand stroke's sample as a document point. The engine places fractional logical positions, so the time keeps
      the pointer's place inside the bar and the stroke stays under the pointer (a drawing anchor lands on a whole bar).
      Brick charts address their points by display key instead of a bar interval, so a stroke there lands on whole bricks. */
  freehandPoint(pane: number, x: number, y: number): Point | null {
    const layer = this.layer(pane);
    if (!layer) return null;
    if (BRICK_CHART_TYPES.has(this.type)) return layer.fromPixel(x, y);
    // The engine's coordinateToLogical rounds up to the next bar, which would quantise a stroke to bar opens; the
    // visible range's own interpolation keeps the sample where the pointer is, inside the bar (the time map turns the
    // fractional position into that instant).
    const time = this.chart.timeScale(), range = time.getVisibleLogicalRange(), width = time.width();
    const price = layer.series.coordinateToPrice(y);
    if (!range || width <= 0 || price === null) return null;
    const logical = range.from + (x / width) * (range.to - range.from);
    const instant = this.timeMap.toTime(logical);
    // The document stores whole milliseconds; rounding keeps the point inside the same pixel.
    return instant === null ? null : { time: Math.round(instant), price };
  }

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
    return logical === null ? null : this.timeAtLogical(Math.round(logical));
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

  setMagnet(on: boolean): void { this.chart.applyOptions({ crosshair: { mode: on ? CrosshairMode.MagnetOHLC : CrosshairMode.Normal } }); }

  /** The main price scale: its mode, auto fit, inversion and side (moving it moves every pane's scale; indicators follow). */
  setScale(change: { mode?: ScaleMode; auto?: boolean; invert?: boolean; side?: ScaleSide }): void {
    if (change.side && change.side !== this.side) {
      this.side = change.side;
      const margins = { scaleMargins: { top: 0.1, bottom: 0.08 } };
      this.chart.applyOptions({ leftPriceScale: { visible: this.side === "left", ...margins }, rightPriceScale: { visible: this.side === "right", ...margins } });
      this.main.applyOptions({ priceScaleId: this.side });
    }
    if (change.mode) this.measured = change.mode === "percent" || change.mode === "indexed";
    this.main.priceScale().applyOptions({
      ...(change.mode ? { mode: MODES[change.mode] } : {}), ...(change.auto === undefined ? {} : { autoScale: change.auto }),
      ...(change.invert === undefined ? {} : { invertScale: change.invert }),
    });
    this.measuredScale();
  }

  private measured = false;
  /** The series on the measured scale and their own fits. */
  private readonly measuredFits = new Map<ISeriesApi<SeriesType, number>, AutoscaleInfo | null>();

  /** The scale the price pane's indicator outputs go on. */
  indicatorScale(): string { return this.measured ? MEASURED_SCALE : this.side; }

  /** A series put on the measured scale: the scale takes the main scale's price range (no margins, the same inversion),
      so a price is at the same height on both; the series' own fit goes into the main scale's. */
  measure(series: ISeriesApi<SeriesType, number>): void {
    this.measuredFits.set(series, null);
    series.applyOptions({ autoscaleInfoProvider: (own: () => AutoscaleInfo | null) => {
      this.measuredFits.set(series, own());
      const height = this.main.getPane().getHeight(), top = this.main.coordinateToPrice(0), bottom = this.main.coordinateToPrice(height);
      return top === null || bottom === null ? null : { priceRange: { minValue: Math.min(top, bottom), maxValue: Math.max(top, bottom) } };
    } });
    this.measuredScale();
  }

  /** Every series leaves the chart through here: the labels and the measured scale know their series. */
  removeSeries(series: ISeriesApi<SeriesType, number>): void {
    this.labels.forget(series);
    this.measuredFits.delete(series);
    this.chart.removeSeries(series);
  }

  private measuredScale(): void {
    if (!this.measuredFits.size) return;
    this.chart.priceScale(MEASURED_SCALE, this.pricePane).applyOptions({ scaleMargins: { top: 0, bottom: 0 }, invertScale: this.main.priceScale().options().invertScale });
  }

  /** The main scale fits the measured indicator outputs too, as it fits them on its own scale otherwise. Their fits are
      from the last frame (the main scale is fitted before overlays), which no one sees. */
  private readonly mainAutoscale = (own: () => AutoscaleInfo | null): AutoscaleInfo | null => {
    const base = own();
    if (!this.measured) return base;
    let range = base?.priceRange ?? null;
    for (const [series, own] of this.measuredFits) {
      const fit = series.options().visible ? own?.priceRange : null;
      if (fit) range = range ? { minValue: Math.min(range.minValue, fit.minValue), maxValue: Math.max(range.maxValue, fit.maxValue) } : fit;
    }
    return range ? { ...base, priceRange: range } : base;
  };

  /** Chart's wheel zoom sensitivity changed in the settings window. */
  setWheelZoom(value: number): void { this.wheelZoom = clampWheelZoom(value); }

  autoScale(): boolean { return this.main.priceScale().options().autoScale; }

  /** TradingView's Reset chart view: newest bars at the default spacing, price scale back on auto. */
  resetView(): void {
    this.markUserDriven();
    this.chart.timeScale().applyOptions({ barSpacing: 6, rightOffset: RIGHT_MARGIN });
    this.chart.timeScale().scrollToPosition(RIGHT_MARGIN, false);
    this.setScale({ auto: true });
  }

  // ── view and pointer ──────────────────────────────────────────────────

  /** Wheel zoom keeps the bar under the pointer where it is, so it follows the crosshair; a pointer outside the plot
      leaves the right edge where it was, and sideways wheel scrolls. */
  private readonly wheel = (event: WheelEvent) => {
    event.preventDefault(); event.stopPropagation();
    this.markUserDriven();
    const time = this.chart.timeScale(), range = time.getVisibleLogicalRange();
    if (!range) return;
    const spacing = time.options().barSpacing, width = time.width();
    if (width <= 0) return;
    if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
      const bars = event.deltaX / spacing;
      time.setVisibleLogicalRange({ from: range.from + bars, to: range.to + bars });
      return;
    }
    // Chart's wheel zoom sensitivity scales the wheel's amount only: 1 is the standard speed, lower is slower.
    const factor = wheelZoomFactor(event.deltaY, event.deltaMode, this.wheelZoom);
    // Zooming out stops once every bar and the right margin fit (TradingView); then the left edge is the first bar.
    const fit = (width - 1) / Math.max(1, this.applied + RIGHT_MARGIN);
    const span = (width - 1) / Math.max(Math.min(spacing, fit), 0.05, Math.min(60, spacing * factor));
    // The pointer's place in the plot, past the left price scale; null when it is outside the plot (a wheel over a price
    // scale), which leaves the right edge where it was.
    const left = this.chart.priceScale("left").width();
    const local = event.clientX - this.element.getBoundingClientRect().left - left;
    const x = local < 0 || local > width ? null : local;
    const anchor = x === null ? null : time.coordinateToLogical(x);
    time.setVisibleLogicalRange(anchoredRange(range, anchor, x === null ? 1 : x / width, span));
  };

  private readonly crosshair = (param: MouseEventParams<number>) => {
    const at = param.point && param.logical !== undefined
      ? {
          index: param.logical >= 0 && param.logical < this.applied ? Math.round(param.logical) : null,
          time: param.time ?? null,
          x: param.point.x,
          y: param.point.y,
          paneIndex: param.paneIndex ?? 0,
          fromPointer: param.sourceEvent !== undefined,
        }
      : null;
    for (const listener of this.crosshairListeners) listener(at);
    for (const listener of this.readoutListeners) listener(at?.index ?? null);
  };

  private readonly range = (range: LogicalRange | null) => {
    if (this.placing) return;
    const interactive = this.userDriven && !this.syncSuppressed;
    for (const listener of this.rangeListeners) listener(range, interactive);
  };

  onCrosshair(listener: (at: CrosshairAt | null) => void): () => void { this.crosshairListeners.add(listener); return () => this.crosshairListeners.delete(listener); }
  /** Includes programmatic crosshairs, which never emit a pointer move from Lightweight Charts. */
  onReadout(listener: (index: number | null) => void): () => void { this.readoutListeners.add(listener); return () => this.readoutListeners.delete(listener); }
  onVisibleRange(listener: (range: LogicalRange | null, interactive: boolean) => void): () => void { this.rangeListeners.add(listener); return () => this.rangeListeners.delete(listener); }

  /** Another chart's crosshair, matched by time to the last bar at or before it. */
  showCrosshairAt(time: number | null): void {
    const index = time === null ? -1 : upperBound(this.bars.time, time) - 1;
    const price = index >= 0 ? this.bars.close[index] : Number.NaN;
    const canPlace = index >= 0 && index < this.applied
      && Number.isFinite(price)
      && !(this.type === "point_figure" && this.options.box === null)
      && this.main.priceToCoordinate(price) !== null;
    if (!canPlace) this.chart.clearCrosshairPosition();
    else this.chart.setCrosshairPosition(price, this.bars.time[index], this.main);
    for (const listener of this.readoutListeners) listener(index < 0 ? null : index);
  }

  visibleRange(): LogicalRange | null { return this.chart.timeScale().getVisibleLogicalRange(); }

  /** The first and last visible bars (indexes), and whether the view follows the newest bar. Counted on the bars applied
      to the engine: a new bar is in the data a frame before the view follows it. */
  visibleBars(): { from: number; to: number; following: boolean } | null {
    const range = this.chart.timeScale().getVisibleLogicalRange(), last = this.applied - 1;
    if (!range || last < 0) return null;
    const from = Math.min(last, Math.max(0, Math.ceil(range.from)));
    return { from, to: Math.max(from, Math.min(last, Math.floor(range.to))), following: this.isFollowing() };
  }

  /** Show the bars between two times (time range buttons, go to date). */
  showTimes(from: number, to: number): void {
    const start = this.timeMap.toLogical(from), end = this.timeMap.toLogical(to);
    if (start === null || end === null) return;
    this.markUserDriven();
    this.chart.timeScale().setVisibleLogicalRange({ from: start, to: end + 2 });
  }

  /** Sync exact visible date range across multi-chart panes without extra padding drift or echo bounce. */
  syncDateRange(from: number, to: number): void {
    const start = this.timeMap.toLogical(from), end = this.timeMap.toLogical(to);
    if (start === null || end === null || end <= start) return;
    this.suppressRangeSync();
    const cur = this.chart.timeScale().getVisibleLogicalRange();
    if (cur && Math.abs(cur.from - start) < 1e-4 && Math.abs(cur.to - end) < 1e-4) return;
    this.chart.timeScale().setVisibleLogicalRange({ from: start, to: end });
  }

  /** Puts a time in the middle of the view, keeping how many bars are shown. */
  centerOn(time: number): void {
    const at = this.timeMap.toLogical(time), range = this.chart.timeScale().getVisibleLogicalRange();
    if (at === null || !range) return;
    const half = (range.to - range.from) / 2;
    this.markUserDriven();
    this.chart.timeScale().setVisibleLogicalRange({ from: at - half, to: at + half });
  }

  /** Sync time center across multi-chart panes without echoing back to other charts. */
  syncCenterOn(time: number): void {
    const at = this.timeMap.toLogical(time), range = this.chart.timeScale().getVisibleLogicalRange();
    if (at === null || !range) return;
    const half = (range.to - range.from) / 2;
    this.suppressRangeSync();
    if (Math.abs((range.from + range.to) / 2 - at) < 1e-4) return;
    this.chart.timeScale().setVisibleLogicalRange({ from: at - half, to: at + half });
  }

  /** The alerts on this symbol that compare the price with a value; each is a dashed line with its label on the scale
      (TradingView's alert lines). Dragging one moves its alert, when the alert has a single price value to move. */
  setAlertLines(lines: AlertLine[]): void {
    this.alertLines = lines;
    for (const line of this.alertPriceLines) this.main.removePriceLine(line);
    const { color, width, style } = this.alertLook;
    this.alertPriceLines = lines.map(line => this.main.createPriceLine({
      price: line.price, color: color ?? this.options.colors.accent, lineWidth: (width ?? 1) as 1, lineStyle: ALERT_STYLES[style ?? "dashed"], axisLabelVisible: false, title: t("Alert"),
    }));
    // The alerts changed under a drag: the line it was started on is followed into the new set by its own key (a line
    // that is gone ends the drag).
    const drag = this.alertDrag;
    if (drag) {
      const at = lines.findIndex(line => line.key === drag.key);
      if (at < 0) this.endAlertDrag("gone");
      else {
        drag.line = lines[at]; drag.priceLine = this.alertPriceLines[at];
        drag.line.price = drag.price; drag.priceLine.applyOptions({ price: drag.price });
      }
    }
    this.mainLabels.update();
  }

  /** Where each alert line is in the price pane (its y), for the settings button beside its price label. Each line has
      its own key: one alert can have a line at each of its values. */
  alertLinePositions(): { key: string; alertId: string; y: number | null }[] {
    return this.alertLines.map(line => ({ key: line.key, alertId: line.alertId, y: this.main.priceToCoordinate(line.price) }));
  }

  /** Chart settings › Alerts: the alert lines' colour, width and style. */
  setAlertLook(look: AlertLook): void {
    if (JSON.stringify(look) === JSON.stringify(this.alertLook)) return;
    this.alertLook = look;
    this.setAlertLines(this.alertLines);
  }

  /** Whether the pointer may drag alert lines: off while a drawing tool is armed and owns the pointer (binding.ts). */
  setAlertEditing(enabled: boolean): void {
    if (enabled === this.alertEditing) return;
    if (!enabled) { this.endAlertDrag("cancel", false); this.alertCursor = false; }
    this.alertEditing = enabled;
  }

  private alertLook: AlertLook = {};
  /** The alert lines shown: one per price, with the alert it belongs to. */
  private alertLines: AlertLine[] = [];
  private alertPriceLines: IPriceLine[] = [];
  /** Alert lines can be dragged; a drawing tool being armed takes the pointer instead. */
  private alertEditing: boolean;
  private alertDrag: AlertDrag | null = null;
  /** The pointer is near a draggable alert line and the resize cursor is ours. */
  private alertCursor = false;
  /** The chart pans with the pointer; off while an alert line is dragged. */
  private chartDrag = true;

  /** The draggable alert line within a few pixels of a y in the price pane. */
  private alertLineAt(y: number): AlertLine | null {
    let found: AlertLine | null = null, nearest = ALERT_GRAB;
    for (const line of this.alertLines) {
      if (!line.draggable) continue;
      const at = this.main.priceToCoordinate(line.price);
      if (at === null) continue;
      const distance = Math.abs(at - y);
      if (distance <= nearest) { nearest = distance; found = line; }
    }
    return found;
  }

  /** A price at the chart's precision: a dragged line lands on a value the scale can show. */
  private roundedPrice(price: number): number {
    return Number(price.toFixed(Math.max(0, Math.min(12, this.options.format.precision))));
  }

  private previewAlertPrice(drag: AlertDrag, price: number): void {
    if (price === drag.price) return;
    drag.price = price;
    drag.line.price = price;
    drag.priceLine.applyOptions({ price });
    this.mainLabels.update();
  }

  /** Ends a drag: `move` sends the new price to the chart's owner, `cancel` puts the line back, `gone` drops a line
      whose alert left the chart. `restoreCursor` is off when a drawing tool already set its own cursor. */
  private endAlertDrag(outcome: "move" | "cancel" | "gone", restoreCursor = true): void {
    const drag = this.alertDrag;
    if (!drag) return;
    this.alertDrag = null;
    try { if (this.element.hasPointerCapture(drag.pointerId)) this.element.releasePointerCapture(drag.pointerId); } catch { /* already released */ }
    this.setChartPanning(true);
    // Every outcome puts the pointer's own cursor back, the line disappearing under the drag included.
    if (restoreCursor) this.element.style.cursor = this.alertEditing ? drag.cursor : "";
    this.alertCursor = false;
    if (outcome === "gone") return;
    if (outcome === "move") { if (drag.price !== drag.original) this.options.onAlertMoved?.(drag.alertId, drag.price); return; }
    drag.line.price = drag.original;
    drag.priceLine.applyOptions({ price: drag.original });
    this.mainLabels.update();
  }

  /** The engine pans from a press on the canvas; while a line is dragged it must not (the price scale's drags neither). */
  private setChartPanning(on: boolean): void {
    if (on === this.chartDrag) return;
    this.chartDrag = on;
    this.chart.applyOptions(on ? {
      handleScroll: { pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: true },
      handleScale: { axisPressedMouseMove: true },
    } : {
      handleScroll: { pressedMouseMove: false, horzTouchDrag: false, vertTouchDrag: false },
      handleScale: { axisPressedMouseMove: false },
    });
  }

  /** A press on an alert line starts its drag, before the engine's own press (which is stopped) and the drawing tool's. */
  private readonly alertPointerDown = (event: PointerEvent) => {
    if (!this.alertEditing || this.alertDrag || event.button !== 0) return;
    const hit = this.paneAt(event.clientX, event.clientY);
    if (!hit || hit.pane !== this.pricePane) return;
    const line = this.alertLineAt(hit.y);
    if (!line) return;
    const price = this.main.coordinateToPrice(hit.y), priceLine = this.alertPriceLines[this.alertLines.indexOf(line)];
    if (price === null || !Number.isFinite(price) || !priceLine) return;
    event.stopPropagation(); event.preventDefault();
    this.element.focus({ preventScroll: true });
    // The cursor we put back is the one before the hover's resize cursor, not that cursor itself.
    const cursor = this.alertCursor ? "" : this.element.style.cursor;
    this.alertDrag = { pointerId: event.pointerId, key: line.key, alertId: line.alertId, line, priceLine, original: line.price, price: line.price, offset: price - line.price, cursor };
    try { this.element.setPointerCapture(event.pointerId); } catch { /* the pointer still moves over the element */ }
    this.setChartPanning(false);
    this.element.style.cursor = "ns-resize";
  };

  /** The compatibility press after an alert's pointer press: the engine starts panning from mousedown, so it stops here. */
  private readonly alertMouseDown = (event: MouseEvent) => {
    if (!this.alertDrag) return;
    event.stopImmediatePropagation(); event.preventDefault();
  };

  private readonly alertPointerMove = (event: PointerEvent) => {
    const drag = this.alertDrag;
    if (drag) {
      if (event.pointerId !== drag.pointerId) return;
      event.stopPropagation(); event.preventDefault();
      const price = this.main.coordinateToPrice(this.local(this.pricePane, event.clientX, event.clientY).y);
      if (price === null || !Number.isFinite(price)) return;
      this.previewAlertPrice(drag, this.roundedPrice(price - drag.offset));
      return;
    }
    if (!this.alertEditing) return;
    const hit = this.paneAt(event.clientX, event.clientY);
    const near = !!hit && hit.pane === this.pricePane && this.alertLineAt(hit.y) !== null;
    if (near === this.alertCursor) return;
    this.alertCursor = near;
    this.element.style.cursor = near ? "ns-resize" : "";
  };

  private readonly alertPointerUp = (event: PointerEvent) => {
    const drag = this.alertDrag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    event.stopPropagation(); event.preventDefault();
    // The pane can be left while dragging (an extrapolated price may be zero or negative): nothing is sent then.
    if (!(drag.price > 0)) { this.endAlertDrag("cancel"); return; }
    this.endAlertDrag("move");
  };

  /** A cancelled pointer (the window lost it) leaves the alert where it was, like Esc. */
  private readonly alertPointerCancel = (event: PointerEvent) => {
    if (!this.alertDrag || event.pointerId !== this.alertDrag.pointerId) return;
    this.endAlertDrag("cancel");
  };

  /** Esc while dragging puts the line back where it was (the drawing tool's Esc then still works). */
  private readonly alertKey = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !this.alertDrag) return;
    event.stopImmediatePropagation(); event.preventDefault();
    this.endAlertDrag("cancel");
  };

  /** Chart settings › Scales and lines: the main series' last price label on the scale and its line across the chart. */
  setLastPrice(label: boolean, line: boolean): void {
    this.lastPrice = { label, line };
    this.main.applyOptions({ priceLineVisible: line });
    this.mainLabels.update();
  }

  private readonly mainLabelsOf = (series: ISeriesApi<SeriesType, number>): PriceLabel[] => {
    const last = this.lastPrice.label ? lastValueLabel(series) : [], closeTime = this.closeTime;
    if (last.length && closeTime !== null && closeTime > Date.now()) last[0].under = { text: countdownText(closeTime - Date.now()) };
    const alert = this.alertLook.color ?? this.options.colors.accent;
    return [...last, ...this.alertLines.map(line => ({ price: line.price, color: alert }))];
  };

  /** The symbol and interval drawn faintly in the middle of the price pane (Canvas › Watermark), or none. */
  setWatermark(text: string | null): void {
    this.watermarkText = text;
    if (text === null) { this.watermark?.detach(); this.watermark = null; return; }
    const options = { horzAlign: "center" as const, vertAlign: "center" as const, lines: [{ text, color: this.options.colors.watermark, fontSize: 48, fontFamily: tokenValue("--tx-font") }] };
    if (this.watermark) this.watermark.applyOptions(options);
    else this.watermark = createTextWatermark(this.main.getPane(), options);
  }

  /** The countdown under the last price label to this close time (the forming bar's), or none. Called every second. */
  setCountdown(closeTime: number | null): void {
    if (closeTime === null && this.closeTime === null) return;
    this.closeTime = closeTime;
    this.mainLabels.update();
  }

  screenshot(): HTMLCanvasElement { return this.chart.takeScreenshot(true); }

  /** Run a task on the next frame, once however often it is asked for. */
  schedule(task: () => void): void {
    this.frameTasks.add(task);
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      const tasks = [...this.frameTasks]; this.frameTasks.clear();
      for (const run of tasks) run();
    });
  }
}
