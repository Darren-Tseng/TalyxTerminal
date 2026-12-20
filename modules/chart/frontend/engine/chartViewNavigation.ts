/* Viewport navigation, wheel zoom accumulation, ResizeObserver coordination, crosshair & range events for ChartView. */
import type { IChartApiBase, LogicalRange, MouseEventParams } from "lightweight-charts";
import type { Bars } from "./bars";
import { upperBound, type TimeMap } from "./timeMap";
import type { ChartType, MainSeries } from "./mainSeries";
import {
  DEFAULT_BAR_SPACING,
  DEFAULT_WHEEL_ZOOM,
  FOOTPRINT_MIN_INITIAL_SPACING,
  RIGHT_MARGIN,
  clampWheelZoom,
  computeAnchoredRange,
  computeWheelRange,
  footprintInitialSpacing,
  effectiveCrosshairOptions,
  leftRunwaySlots,
  logicalOfRow,
  rowOfLogical,
  shouldRestoreNormalBarSpacing,
  type CrosshairLineVisibility,
  type CursorMode,
  type TimeWindow,
  type WheelRangeState,
} from "./chartViewScale";

/** Compute a range centered on `at` that preserves `range`'s width while clamping left of bar 0 and preventing short
    histories (e.g. switching 1m -> 1w) from pushing dozens of empty future bars onto the right edge. All of `at`,
    `barCount` and the result are **global rows** (`range` is read for its width only, which is a count); the caller
    turns the result into engine logical indexes with the chart's origin. */
export function centeredRange(
  at: number,
  range: { from: number; to: number },
  barCount?: number,
): { from: number; to: number } {
  const width = Math.max(0, range.to - range.from);
  const half = width / 2;
  let from = at - half;
  if (from < 0) from = 0;
  let to = from + width;
  if (barCount !== undefined && barCount > 0) {
    const last = barCount - 1;
    const maxMargin = Math.min(RIGHT_MARGIN, Math.max(1, Math.floor(barCount * 0.15)));
    const maxRight = last + maxMargin;
    if (to > maxRight) {
      to = Math.max(maxRight, 1);
      from = Math.max(0, to - width);
      if (from === 0) to = Math.max(maxRight, 1);
    }
  }
  return { from, to };
}

/** Rows the series hold beyond each edge of the view, in visible spans: the series window is the visible range plus one
    span on each side, so the main series never holds more than three visible spans of rows (T2 allows up to five)
    whatever the resident window. A prepend pays only for the rows it brings into the main series (the whitespace series
    is rebuilt with the window, as before 2A), and a pan pays for one span of rows. Round 17 pushed this from two spans
    to one (the second T4 lever): with the axis bounded, every data-window application costs O(rows on the axis), so a
    narrower window is the cheapest way to keep a single application's frame inside the 150 ms budget. */
export const WINDOW_SLACK_SPANS = 1;

/** The rows the main series hold around a visible range, as indexes into the bars: `[first, last)`. The window ends at
    the newest row while the view follows it (no right margin), and reaches {@link WINDOW_SLACK_SPANS} visible spans past
    the view on each side otherwise. Both ends clamp to the rows that exist; the width is capped at (1 + 2 × slack) visible
    spans because the fractional edges of a view can otherwise add a row to the target. */
export function seriesWindow(from: number, to: number, rows: number, following: boolean): { first: number; last: number } {
  const span = Math.max(1, to - from);
  const slack = WINDOW_SLACK_SPANS * span;
  let first = Math.min(rows, Math.max(0, Math.floor(from - slack)));
  const last = following ? rows : Math.min(rows, Math.max(first, Math.ceil(to + slack) + 1));
  const cap = Math.max(2, Math.floor((1 + 2 * WINDOW_SLACK_SPANS) * span));
  if (last - first > cap) first = Math.max(0, last - cap);
  return { first, last };
}

/** Whether the visible range has left the series window far enough to move it: the view came within half the slack of an
    edge (another pan would leave it there, and every time the window moves it slides on the chart) or is more than twice
    the slack past one. A window already against the start of the bars, or at the newest row while the view follows it,
    cannot move further that way and is left alone: the round-10 range where the visible span is wider than the window
    stays head-pinned without a rebuild on every range change. */
export function windowNeedsRefresh(from: number, to: number, rows: number, first: number, last: number): boolean {
  const span = Math.max(1, to - from);
  const slack = WINDOW_SLACK_SPANS * span, margin = slack / 2;
  const ahead = from - first;
  if (first !== 0 && (ahead < margin || ahead > 2 * slack)) return true;
  if (to >= rows - 1) return last !== rows;
  if (last === rows) return false;
  const behind = last - 1 - to;
  return behind < margin || behind > 2 * slack;
}

export interface CrosshairAt {
  index: number | null;
  time: number | null;
  x: number;
  y: number;
  paneIndex: number;
  fromPointer: boolean;
}

export interface CrosshairShowOptions {
  /** Explicit price level to project the horizontal line to, or null when no comparable price exists. */
  price?: number | null;
  /** When true, hide the horizontal line and price label unless `price` falls inside the price pane. */
  hideHorzWithoutPrice?: boolean;
}

export interface ResizableChart {
  resize(width: number, height: number): void;
}

/** One observer sizes every chart, on the next frame: resizing a canvas inside the observer's callback (the engine's
    own autoSize) changes layout under it and the browser reports a resize loop. */
const sizing = new Map<Element, ResizableChart>();
let sizes = new Map<ResizableChart, { width: number; height: number }>();
let sizeFrame = 0;
let resizer: ResizeObserver | null = null;

export function observeSize(element: Element, view: ResizableChart): void {
  resizer ??= new ResizeObserver(entries => {
    for (const entry of entries) {
      const owner = sizing.get(entry.target);
      if (owner) sizes.set(owner, entry.contentRect);
    }
    if (sizeFrame) return;
    sizeFrame = requestAnimationFrame(() => {
      sizeFrame = 0;
      const due = sizes;
      sizes = new Map();
      for (const [owner, size] of due) owner.resize(Math.floor(size.width), Math.floor(size.height));
    });
  });
  sizing.set(element, view);
  resizer.observe(element);
}

export function unobserveSize(element: Element, view: ResizableChart): void {
  sizing.delete(element);
  sizes.delete(view);
  resizer?.unobserve(element);
}

export interface NavigationHost {
  element: HTMLElement;
  chart: IChartApiBase<number>;
  getMain(): MainSeries;
  getBars(): Bars;
  getTimeMap(): TimeMap;
  getType(): ChartType;
  getBox(): number | null;
  getApplied(): number;
  /** The global row of the chart's logical 0 (ChartView's `originRow`): the one mapping between logical indexes and
      the global rows every caller outside the engine uses. */
  getOrigin(): number;
  getPricePaneHeight(): number;
  setAutoScale(): void;
}

export interface PlacingToken {
  keep: TimeWindow | null;
  frame: number;
  interactive: boolean;
}

export class ChartNavigationController {
  private readonly crosshairListeners = new Set<(at: CrosshairAt | null) => void>();
  private readonly readoutListeners = new Set<(index: number | null) => void>();
  private readonly rangeListeners = new Set<(range: LogicalRange | null, interactive: boolean) => void>();
  /** A new window is being put on the scale. Lightweight Charts moves the scale at its next paint, so until then the
      ranges it reports are old indexes over the new bars: they are not the user's and are not passed on, and a window
      that comes meanwhile takes the place asked for (`keep`, or the newest bar), not the one shown. */
  private placing: PlacingToken | null = null;
  /** Async suppression for programmatic range changes (multi-chart sync, resize, shift, restore) so deferred rAF
      callbacks from Lightweight Charts never echo back to other charts. */
  private syncSuppressed = false;
  private syncSuppressFrame = 0;
  private userDriven = false;
  /** True when the current viewport was clamped narrow only because a tiny initial/filling page had fewer bars than
      fit on screen; until the user zooms/pans, a subsequent full replace re-anchors at normal spacing instead of
      locking the chart to a 2-candle zoom. */
  private anchoredShort = false;
  /** Pre-clamp barSpacing saved when a tiny/partial page stretches barSpacing across the viewport, restored on full replace. */
  private preShortSpacing: number | null = null;
  /** Target range/spacing accumulated from wheel events in the current animation frame before LWC paints. */
  private pendingWheelRange: WheelRangeState | null = null;
  private wheelFrame = 0;
  private preFootprintSpacing: number | null = null;
  /** Wheel zoom sensitivity against standard speed (`wheelZoomSensitivity`, default 1.0). */
  private wheelZoom = DEFAULT_WHEEL_ZOOM;
  /** The cursor mode's crosshair lines (ChartView.setCursorMode); the drawn crosshair is the pointer unless arrow. */
  private cursorMode: CursorMode = "crosshair";
  /** True while synced crosshair temporarily hides the horizontal line & price label (non-comparable or off-screen price). */
  private horzLineSuppressed = false;
  /** The line visibility last written to the chart (the engine starts with both lines and labels shown). */
  private appliedHorz: CrosshairLineVisibility = { visible: true, labelVisible: true };
  private appliedVert: CrosshairLineVisibility = { visible: true, labelVisible: true };

  constructor(private readonly host: NavigationHost) {
    const { chart, element } = host;
    chart.subscribeCrosshairMove(this.crosshair);
    chart.timeScale().subscribeVisibleLogicalRangeChange(this.range);
    element.addEventListener("wheel", this.wheel, { capture: true, passive: false });
    element.addEventListener("pointerenter", this.onPointerEnter, { capture: true, passive: true });
    element.addEventListener("pointerdown", this.onPointerInteraction, { capture: true, passive: true });
    element.addEventListener("touchstart", this.onPointerInteraction, { capture: true, passive: true });
    element.addEventListener("dblclick", this.onPointerInteraction, { capture: true, passive: true });
  }

  dispose(): void {
    this.resetPendingWheel();
    if (this.placing) cancelAnimationFrame(this.placing.frame);
    if (this.syncSuppressFrame) cancelAnimationFrame(this.syncSuppressFrame);
    const { chart, element } = this.host;
    element.removeEventListener("wheel", this.wheel, { capture: true });
    element.removeEventListener("pointerenter", this.onPointerEnter, { capture: true });
    element.removeEventListener("pointerdown", this.onPointerInteraction, { capture: true });
    element.removeEventListener("touchstart", this.onPointerInteraction, { capture: true });
    element.removeEventListener("dblclick", this.onPointerInteraction, { capture: true });
    chart.unsubscribeCrosshairMove(this.crosshair);
    chart.timeScale().unsubscribeVisibleLogicalRangeChange(this.range);
  }

  private readonly onPointerEnter = () => {
    this.setHorzLineSuppressed(false);
  };

  /** The cursor mode changed: redraw the crosshair lines/labels the mode allows (suppression still applies to the horizontal line). */
  setCursorMode(mode: CursorMode): void {
    if (mode === this.cursorMode) return;
    this.cursorMode = mode;
    this.applyCrosshairVisibility();
  }

  private setHorzLineSuppressed(suppressed: boolean): void {
    if (suppressed === this.horzLineSuppressed) return;
    this.horzLineSuppressed = suppressed;
    this.applyCrosshairVisibility();
  }

  /** Write only the lines whose visibility changed, so a mode's hidden line is never re-shown by pointer/sync events. */
  private applyCrosshairVisibility(): void {
    const next = effectiveCrosshairOptions(this.cursorMode, this.horzLineSuppressed);
    const patch: { horzLine?: CrosshairLineVisibility; vertLine?: CrosshairLineVisibility } = {};
    if (next.horzLine.visible !== this.appliedHorz.visible || next.horzLine.labelVisible !== this.appliedHorz.labelVisible) {
      patch.horzLine = next.horzLine;
    }
    if (next.vertLine.visible !== this.appliedVert.visible || next.vertLine.labelVisible !== this.appliedVert.labelVisible) {
      patch.vertLine = next.vertLine;
    }
    if (!patch.horzLine && !patch.vertLine) return;
    if (patch.horzLine) this.appliedHorz = { ...patch.horzLine };
    if (patch.vertLine) this.appliedVert = { ...patch.vertLine };
    this.host.chart.applyOptions({ crosshair: patch });
  }

  /** Chart settings › Wheel zoom sensitivity (0.1 to 3.0; 1 is the standard speed). */
  setWheelZoom(value: number | undefined): void { this.wheelZoom = clampWheelZoom(value); }

  resetPendingWheel(): void {
    this.pendingWheelRange = null;
    if (this.wheelFrame) {
      cancelAnimationFrame(this.wheelFrame);
      this.wheelFrame = 0;
    }
  }

  beginPlacing(keep: TimeWindow | null): PlacingToken {
    if (this.placing) cancelAnimationFrame(this.placing.frame);
    const placing: PlacingToken = { keep, frame: 0, interactive: false };
    this.placing = placing;
    return placing;
  }

  finishPlacing(placing: PlacingToken): void {
    // Lightweight Charts asked for its paint during setBars, so this frame comes after it.
    placing.frame = requestAnimationFrame(() => {
      const interactive = placing.interactive;
      this.placing = null;
      const range = this.host.chart.timeScale().getVisibleLogicalRange();
      // A restored runway range past the wall re-emits through the normal range path once clamped.
      if (range && this.clampToRunway(range)) return;
      for (const listener of this.rangeListeners) listener(range, interactive);
    });
  }

  /** The runway wall as a clamp: shifts a range whose left edge passed the runway back to it, width kept. */
  private clampToRunway(range: LogicalRange): boolean {
    // The runway is the blank before the first bar, so it exists only at the true head of the history. Away from it there
    // is no "before the first bar": the axis lead is the only blank, and the axis refresh keeps the view inside the axis.
    if (this.host.getOrigin() !== 0) return false;
    const minFrom = -leftRunwaySlots(Math.max(1, range.to - range.from));
    if (range.from >= minFrom) return false;
    const delta = minFrom - range.from;
    this.host.chart.timeScale().setVisibleLogicalRange({ from: minFrom, to: range.to + delta });
    return true;
  }

  fitSnapshot(): void {
    this.resetPendingWheel();
    const count = this.host.getBars().time.length;
    if (count === 0) return;
    const scale = this.host.chart.timeScale();
    scale.applyOptions({ minBarSpacing: Math.min(0.05, Math.max(1, this.host.element.clientWidth / 2) / count) });
    scale.fitContent();
  }

  isFollowing(): boolean {
    const range = this.host.chart.timeScale().getVisibleLogicalRange();
    return range !== null && range.to >= (this.latestLogical() ?? -1);
  }

  isAwayFromLatest(): boolean {
    const latest = this.latestLogical();
    if (latest === null) return false;
    const range = this.host.chart.timeScale().getVisibleLogicalRange();
    return range !== null && range.to < latest - 1;
  }

  /** The global row of a logical index on the axis in place (ChartView keeps the only origin). */
  private toRow(logical: number): number { return rowOfLogical(logical, this.host.getOrigin()); }

  /** The logical index of a global row on the axis in place. */
  private toLogical(row: number): number { return logicalOfRow(row, this.host.getOrigin()); }

  /** The logical index of the newest bar, null when no bar is applied. */
  private latestLogical(): number | null {
    const applied = this.host.getApplied();
    return applied > 0 ? this.toLogical(applied - 1) : null;
  }

  shift(bars: number): void {
    const base = this.pendingWheelRange ?? this.host.chart.timeScale().getVisibleLogicalRange();
    if (!base) return;
    if (this.pendingWheelRange) {
      this.pendingWheelRange = {
        from: this.pendingWheelRange.from + bars,
        to: this.pendingWheelRange.to + bars,
        spacing: this.pendingWheelRange.spacing,
      };
    }
    this.suppressRangeSync();
    this.host.chart.timeScale().setVisibleLogicalRange({ from: base.from + bars, to: base.to + bars });
  }

  /** Resize called by the shared ResizeObserver; does not broadcast range changes to other charts. */
  resize(width: number, height: number): void {
    this.resetPendingWheel();
    this.suppressRangeSync();
    this.host.chart.resize(width, height);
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

  private readonly onPointerInteraction = () => {
    this.resetPendingWheel();
    this.markUserDriven();
  };

  private readonly markUserDriven = () => {
    this.userDriven = true;
    this.anchoredShort = false;
    this.preShortSpacing = null;
    if (this.syncSuppressFrame) {
      cancelAnimationFrame(this.syncSuppressFrame);
      this.syncSuppressFrame = 0;
    }
    this.syncSuppressed = false;
  };

  /** The place to keep across a change of the series: the one a window being placed asked for, else the view's. */
  keptWindow(): TimeWindow | null {
    // A short window re-anchors its spacing when the next full window arrives — but only while the view still follows
    // the newest bar. Once the user has scrolled into history the place is theirs, whatever the window size.
    if (this.anchoredShort && !this.userDriven && this.isFollowing()) return null;
    return this.placing ? this.placing.keep : this.host.getApplied() > 0 ? this.timeWindow() : null;
  }

  private timeWindow(): TimeWindow | null {
    const range = this.host.chart.timeScale().getVisibleLogicalRange();
    if (!range) return null;
    return {
      following: this.isFollowing(), right: this.host.getApplied() - 1 - this.toRow(range.to),
      width: range.to - range.from,
      from: this.host.getTimeMap().toTime(this.toRow(range.from)),
      slotOffset: this.toRow(range.from), anchorTime: this.host.getBars().time[0] ?? null,
    };
  }

  /** Whether the view keeps its slot (anchor bar + logical offset) rather than its right margin across a window change. A
      view that reaches past the newest bar (`right < 0`: the max zoom-out case, where the visible span is wider than the
      window it sits on) reads as "following", but its place is still the slot — anchoring it by the right margin moves it
      right by every row a window adds. So it counts as slot-anchored even when nothing was prepended. */
  private anchorsBySlot(keep: TimeWindow, grewOlder: boolean): boolean {
    return !keep.following || grewOlder || keep.right < 0;
  }

  /** The **global row** the kept view lands on in the bars now on the scale: the kept slot offset from the old first
      bar, shifted by that bar's row in the new window (a prepend moves the anchor's row, not the offset). Exact for
      prepends (the backfill case) and inside the runway, where a time-based anchor would extrapolate. Null when the
      anchor bar is gone (a forward slide dropped the window's head), or when the view follows the newest bar — unless
      the window prepended older rows
      (`grewOlder`): then the tail did not move, so the slot still is the place the user sees. That matters at max
      zoom-out, where the visible span is wider than the window and a head-pinned view reaches past the newest bar
      (which would otherwise read as "following" and be dragged right by every prepended row). */
  restoredFrom(keep: TimeWindow, grewOlder = false): number | null {
    if (keep.slotOffset === null || keep.anchorTime === null) return null;
    if (!this.anchorsBySlot(keep, grewOlder)) return null;
    const times = this.host.getBars().time;
    const at = upperBound(times, keep.anchorTime) - 1;
    return at >= 0 && times[at] === keep.anchorTime ? at + keep.slotOffset : null;
  }

  restoreWindow(keep: TimeWindow, grewOlder = false): void {
    this.resetPendingWheel();
    this.anchoredShort = false;
    this.preShortSpacing = null;
    const last = this.host.getBars().time.length - 1;
    // Every branch below is a global row; the engine takes logical indexes, so the origin is taken out once at the end.
    const target = this.restoredFrom(keep, grewOlder) ?? (!this.anchorsBySlot(keep, grewOlder) || keep.from === null
      ? last - keep.right - keep.width
      : this.host.getTimeMap().toLogical(keep.from));
    // A window that dropped the bars the view was on cannot restore the old slot: the view shows the newest bars the
    // window has instead of a range past its end.
    const row = target !== null && last >= 0 && target > last ? Math.max(0, last - keep.width) : target;
    if (row === null) return;
    const from = this.toLogical(row);
    this.suppressRangeSync();
    this.host.chart.timeScale().setVisibleLogicalRange({ from, to: from + keep.width });
  }

  barSpacing(): number { return this.host.chart.timeScale().options().barSpacing; }

  hasUserInteracted(): boolean { return this.userDriven; }

  viewportWidth(): number {
    return this.host.chart.timeScale().width() || this.host.element.clientWidth || 800;
  }

  /** Anchor the viewport cleanly to the newest real bar with bounded right whitespace (never jumping into future whitespace). */
  anchorToLatest(spacing?: number, interactive = false): void {
    this.resetPendingWheel();
    const scale = this.host.chart.timeScale();
    const width = this.viewportWidth();
    const baseSpacing = this.preShortSpacing ?? scale.options().barSpacing;
    const targetSpacing = spacing ?? (this.host.getType() === "footprint"
      ? Math.max(baseSpacing, footprintInitialSpacing(width))
      : baseSpacing || DEFAULT_BAR_SPACING);
    const barCount = this.host.getBars().time.length;
    const origin = this.host.getOrigin();
    // The anchored range is engine math: it counts the rows the axis carries from logical 0, which is the first bar only
    // at the head of the history. Away from it the axis' own head is logical 0, so the count is the rows on the axis.
    const logicalRows = barCount - origin;
    const anchored = computeAnchoredRange(logicalRows, width, targetSpacing);
    if (!anchored) {
      this.anchoredShort = false;
      this.preShortSpacing = null;
      scale.applyOptions({ barSpacing: targetSpacing, rightOffset: RIGHT_MARGIN });
      return;
    }
    const short = !interactive && anchored.from === 0 && logicalRows <= Math.max(1, width / Math.max(0.5, targetSpacing));
    this.anchoredShort = short;
    this.preShortSpacing = short ? (this.preShortSpacing ?? targetSpacing) : null;
    if (interactive) {
      this.markUserDriven();
      if (this.placing) this.placing.interactive = true;
    } else {
      if (this.placing) this.placing.interactive = false;
      this.suppressRangeSync();
    }
    scale.applyOptions({ rightOffset: anchored.rightMargin });
    scale.setVisibleLogicalRange({ from: anchored.from, to: anchored.to });
  }

  ensureMinBarSpacing(minSpacing: number): void {
    const scale = this.host.chart.timeScale();
    const width = this.viewportWidth();
    const cappedMin = Math.min(minSpacing, Math.max(FOOTPRINT_MIN_INITIAL_SPACING, Math.floor(width * 0.42)));
    const current = scale.options().barSpacing;
    if (this.preFootprintSpacing === null && current > 0 && current < cappedMin) {
      this.preFootprintSpacing = Math.max(2, Math.min(36, current));
    }
    if (current < cappedMin) {
      if (this.host.getBars().time.length) {
        this.anchorToLatest(cappedMin);
      } else {
        this.suppressRangeSync();
        scale.applyOptions({ barSpacing: cappedMin, rightOffset: 2 });
      }
    }
  }

  restoreNormalBarSpacing(): void {
    this.resetPendingWheel();
    const saved = this.preFootprintSpacing;
    this.preFootprintSpacing = null;
    const scale = this.host.chart.timeScale();
    const target = saved ?? DEFAULT_BAR_SPACING;
    if (!shouldRestoreNormalBarSpacing(scale.options().barSpacing, target, saved !== null)) return;
    if (!this.host.getBars().time.length) {
      this.suppressRangeSync();
      scale.applyOptions({ barSpacing: target, rightOffset: RIGHT_MARGIN });
      return;
    }
    if (this.isFollowing()) {
      this.anchorToLatest(target);
      return;
    }
    const range = scale.getVisibleLogicalRange();
    if (!range) return;
    const width = scale.width() || this.host.element.clientWidth || 800;
    const span = Math.max(0, width / target - 1);
    const center = (range.from + range.to) / 2;
    const from = Math.max(0, center - span / 2);
    this.suppressRangeSync();
    scale.applyOptions({ rightOffset: RIGHT_MARGIN });
    scale.setVisibleLogicalRange({ from, to: from + span });
  }

  /** TradingView's Reset chart view: newest bars at the default spacing (preserving footprint width when active), price scale back on auto. */
  resetView(interactive = true): void {
    this.resetPendingWheel();
    this.anchoredShort = false;
    this.preShortSpacing = null;
    if (interactive) this.markUserDriven();
    const spacing = this.host.getType() === "footprint" ? footprintInitialSpacing(this.viewportWidth()) : DEFAULT_BAR_SPACING;
    if (this.host.getBars().time.length) {
      this.anchorToLatest(spacing, interactive);
    } else {
      this.host.chart.timeScale().applyOptions({ barSpacing: spacing, rightOffset: RIGHT_MARGIN });
    }
    this.host.setAutoScale();
  }

  /** Logical position under the pointer and its fraction across the plot, or a null anchor outside the plot (over a
      price scale), where wheel zoom falls back to keeping the right edge fixed. Uses LWC's exact edge mapping:
      x = 0 -> from - 0.5, x = width -> to + 0.5, visibleBars = to - from + 1. */
  private pointerAnchor(event: WheelEvent, range: { from: number; to: number }): { anchor: number | null; anchorRatio: number } {
    const width = this.host.chart.timeScale().width();
    const left = this.host.chart.priceScale("left").width();
    const local = event.clientX - this.host.element.getBoundingClientRect().left - left;
    if (width <= 0 || local < 0 || local > width) return { anchor: null, anchorRatio: 0 };
    const ratio = local / width;
    return { anchor: (range.from - 0.5) + ratio * (range.to - range.from + 1), anchorRatio: ratio };
  }

  /** Wheel zoom keeps the bar under the pointer where it is on the plot (falling back to the right edge outside the
      plot); sideways wheel scrolls. Multiple wheel events in the same animation frame accumulate against
      `pendingWheelRange` before Lightweight Charts applies its deferred paint. */
  private readonly wheel = (event: WheelEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (event.deltaX === 0 && event.deltaY === 0) return;
    this.markUserDriven();
    const time = this.host.chart.timeScale();
    const baseRange = this.pendingWheelRange ?? time.getVisibleLogicalRange();
    if (!baseRange) return;
    const baseSpacing = this.pendingWheelRange ? this.pendingWheelRange.spacing : time.options().barSpacing;
    const width = time.width();
    if (width <= 0) return;
    const rangeSpan = baseRange.to - baseRange.from + 1;
    const effectiveWidth = !this.pendingWheelRange && rangeSpan > 0 && baseSpacing > 0 && Math.abs(rangeSpan * baseSpacing - width) < 2
      ? rangeSpan * baseSpacing
      : width;
    const next = computeWheelRange({
      range: baseRange, spacing: baseSpacing, width: effectiveWidth,
      // The wheel math works in logical indexes: the newest bar is at `applied − 1 − origin`, and the runway clamp
      // only exists at the true head of the history (away from it the axis lead is the blank, kept by the axis refresh).
      appliedBars: this.host.getApplied() - this.host.getOrigin(),
      deltaX: event.deltaX, deltaY: event.deltaY, deltaMode: event.deltaMode,
      sensitivity: this.wheelZoom, ...this.pointerAnchor(event, baseRange),
      minFrom: this.host.getOrigin() === 0 ? -leftRunwaySlots(Math.max(1, baseRange.to - baseRange.from)) : 0,
    });
    if (Math.abs(next.from - baseRange.from) < 1e-7 && Math.abs(next.to - baseRange.to) < 1e-7) return;
    this.pendingWheelRange = next;
    time.setVisibleLogicalRange({ from: next.from, to: next.to });
    // Schedule AFTER setVisibleLogicalRange so FIFO rAF ordering guarantees LWC paints first.
    if (this.wheelFrame) cancelAnimationFrame(this.wheelFrame);
    this.wheelFrame = requestAnimationFrame(() => {
      this.wheelFrame = 0;
      this.pendingWheelRange = null;
    });
  };

  private readonly crosshair = (param: MouseEventParams<number>) => {
    if (param.sourceEvent !== undefined) this.setHorzLineSuppressed(false);
    const applied = this.host.getApplied();
    // The readout is one space for every producer: a global row. The pointer path gives a logical index, the programmatic
    // one (`showCrosshairAt`) already has a row, and both must reach `store.hover` as the row into `feed.bars`.
    const row = param.point && param.logical !== undefined ? this.toRow(Math.round(param.logical)) : null;
    const at = param.point && param.logical !== undefined
      ? {
          index: row !== null && row >= 0 && row < applied ? row : null,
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
    // The runway wall: panning (the engine's own scroll) may not carry the view further left than the runway,
    // however long the history load takes. The clamped range re-emits on the next paint within bounds.
    if (range && this.clampToRunway(range)) return;
    const interactive = this.userDriven && !this.syncSuppressed;
    for (const listener of this.rangeListeners) listener(range, interactive);
  };

  onCrosshair(listener: (at: CrosshairAt | null) => void): () => void {
    this.crosshairListeners.add(listener);
    return () => this.crosshairListeners.delete(listener);
  }

  /** Includes programmatic crosshairs, which never emit a pointer move from Lightweight Charts. */
  onReadout(listener: (index: number | null) => void): () => void {
    this.readoutListeners.add(listener);
    return () => this.readoutListeners.delete(listener);
  }

  onVisibleRange(listener: (range: LogicalRange | null, interactive: boolean) => void): () => void {
    this.rangeListeners.add(listener);
    return () => this.rangeListeners.delete(listener);
  }

  /** Another chart's crosshair, matched by time to the last bar at or before it (hidden when outside bar span or viewport). */
  showCrosshairAt(time: number | null, options?: CrosshairShowOptions): void {
    const bars = this.host.getBars(), main = this.host.getMain();
    const index = time === null ? -1 : upperBound(bars.time, time) - 1;
    const applied = this.host.getApplied();
    const withinBar = index >= 0 && index < applied && (
      !(bars.closeTime[index] > bars.time[index]) || (time !== null && time < bars.closeTime[index])
    );
    const visible = withinBar ? this.visibleBars() : null;
    const inView = visible !== null && index >= visible.from && index <= visible.to;
    const fallbackClose = withinBar ? bars.close[index] : Number.NaN;
    const canTime = withinBar && inView
      && !(this.host.getType() === "point_figure" && this.host.getBox() === null);

    let targetPrice = fallbackClose;
    let targetCoord: number | null = null;
    let showHorz = true;
    if (options?.hideHorzWithoutPrice) {
      const syncedPrice = options.price;
      if (canTime && syncedPrice !== undefined && syncedPrice !== null && Number.isFinite(syncedPrice)) {
        const coord = main.priceToCoordinate(syncedPrice);
        const paneHeight = this.host.getPricePaneHeight();
        if (paneHeight > 0 && coord !== null && Number.isFinite(coord) && coord >= 0 && coord <= paneHeight) {
          targetPrice = syncedPrice;
          targetCoord = coord;
          showHorz = true;
        } else {
          showHorz = false;
        }
      } else {
        showHorz = false;
      }
    }

    const canPlace = canTime && Number.isFinite(targetPrice)
      && (targetCoord !== null || main.priceToCoordinate(targetPrice) !== null);
    if (!canPlace) {
      this.setHorzLineSuppressed(false);
      this.host.chart.clearCrosshairPosition();
    } else {
      this.setHorzLineSuppressed(!showHorz);
      this.host.chart.setCrosshairPosition(targetPrice, bars.time[index], main);
    }
    for (const listener of this.readoutListeners) listener(canPlace ? index : null);
  }

  visibleRange(): LogicalRange | null { return this.host.chart.timeScale().getVisibleLogicalRange(); }

  /** The first and last visible bars (indexes), whether the view follows the newest bar, and empty bar slots visible to
      the right of the last bar. Counted on the bars applied to the engine: a new bar is in the data a frame before the
      view follows it. */
  visibleBars(): { from: number; to: number; following: boolean; rightMargin: number } | null {
    const range = this.host.chart.timeScale().getVisibleLogicalRange(), last = this.host.getApplied() - 1;
    if (!range || last < 0) return null;
    // Clamped in logical indexes (the first bar is logical `−origin`) and reported as the global rows callers index with.
    const origin = this.host.getOrigin(), lastLogical = last - origin;
    const fromLogical = Math.min(lastLogical, Math.max(-origin, Math.ceil(range.from)));
    const toLogical = Math.max(fromLogical, Math.min(lastLogical, Math.floor(range.to)));
    return {
      from: origin + fromLogical, to: origin + toLogical,
      following: this.isFollowing(), rightMargin: Math.max(0, Math.floor(range.to) - toLogical),
    };
  }

  /** Show the bars between two times (time range buttons, go to date). */
  showTimes(from: number, to: number): void {
    const timeMap = this.host.getTimeMap();
    const startRow = timeMap.toLogical(from), endRow = timeMap.toLogical(to);
    if (startRow === null || endRow === null) return;
    const start = this.toLogical(startRow), end = this.toLogical(endRow);
    this.resetPendingWheel();
    this.markUserDriven();
    if (this.placing) {
      this.placing.interactive = true;
      const applied = this.host.getApplied();
      this.placing.keep = {
        following: end + 2 >= this.toLogical(applied - 1),
        right: applied - 1 - this.toRow(end + 2),
        width: end + 2 - start,
        from: timeMap.toTime(startRow),
        slotOffset: startRow, anchorTime: this.host.getBars().time[0] ?? null,
      };
    }
    this.host.chart.timeScale().setVisibleLogicalRange({ from: start, to: end + 2 });
  }

  /** Sync exact visible date range across multi-chart panes without extra padding drift or echo bounce. */
  syncDateRange(from: number, to: number): void {
    const timeMap = this.host.getTimeMap();
    const startRow = timeMap.toLogical(from), endRow = timeMap.toLogical(to);
    if (startRow === null || endRow === null || endRow <= startRow) return;
    const start = this.toLogical(startRow), end = this.toLogical(endRow);
    this.resetPendingWheel();
    this.suppressRangeSync();
    const cur = this.host.chart.timeScale().getVisibleLogicalRange();
    if (cur && Math.abs(cur.from - start) < 1e-4 && Math.abs(cur.to - end) < 1e-4) return;
    this.host.chart.timeScale().setVisibleLogicalRange({ from: start, to: end });
  }

  /** Puts a time in the middle of the view, keeping how many bars are shown (clamped to available history); returns
      false when the chart has no bar to place it on. Pass `interactive = false` for programmatic timeframe centering so
      multi-pane sync is not triggered. */
  centerOn(time: number, interactive = true): boolean {
    const row = this.host.getTimeMap().toLogical(time), range = this.host.chart.timeScale().getVisibleLogicalRange();
    if (row === null || !range) return false;
    this.resetPendingWheel();
    this.anchoredShort = false;
    this.preShortSpacing = null;
    if (interactive) {
      this.markUserDriven();
      if (this.placing) this.placing.interactive = true;
    } else {
      if (this.placing) this.placing.interactive = false;
      this.suppressRangeSync();
    }
    const applied = this.host.getApplied();
    // Centred in global rows, placed as logical indexes (the range is read for its width, a count).
    const target = centeredRange(row, range, applied);
    const from = this.toLogical(target.from), to = this.toLogical(target.to);
    if (this.placing) {
      this.placing.keep = {
        following: target.to >= applied - 1,
        right: applied - 1 - target.to,
        width: target.to - target.from,
        from: this.host.getTimeMap().toTime(target.from),
        slotOffset: target.from, anchorTime: this.host.getBars().time[0] ?? null,
      };
    }
    this.host.chart.timeScale().setVisibleLogicalRange({ from, to });
    return true;
  }

  /** Sync time center across multi-chart panes without echoing back to other charts. */
  syncCenterOn(time: number): boolean {
    const row = this.host.getTimeMap().toLogical(time), range = this.host.chart.timeScale().getVisibleLogicalRange();
    if (row === null || !range) return false;
    const applied = this.host.getApplied();
    const target = centeredRange(row, range, applied);
    const from = this.toLogical(target.from), to = this.toLogical(target.to);
    this.resetPendingWheel();
    this.anchoredShort = false;
    this.preShortSpacing = null;
    if (this.placing) this.placing.interactive = false;
    this.suppressRangeSync();
    if (this.placing) {
      this.placing.keep = {
        following: target.to >= applied - 1,
        right: applied - 1 - target.to,
        width: target.to - target.from,
        from: this.host.getTimeMap().toTime(target.from),
        slotOffset: target.from, anchorTime: this.host.getBars().time[0] ?? null,
      };
    }
    if (Math.abs((range.from + range.to) / 2 - (from + to) / 2) < 1e-4) return true;
    this.host.chart.timeScale().setVisibleLogicalRange({ from, to });
    return true;
  }
}
