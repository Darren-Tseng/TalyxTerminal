import { afterEach, describe, expect, it, vi } from "vitest";
import { LineStyle } from "lightweight-charts";
import { BrokenLineSeries, areAdjacentBrokenPoints, safeBarX, type BrokenLinePoint } from "./brokenLine";
import { ChartView, clampNonNegativeScaleMargins, seriesWindow, shouldRestoreNormalBarSpacing, windowNeedsRefresh } from "./ChartView";
import { lastPriceLabel } from "./chartViewOverlays";
import { ChartNavigationController } from "./chartViewNavigation";
import { onScreen } from "./drawingLayer";
import { HlcAreaSeries } from "./hlcArea";
import { CHART_TYPES, mainPoint } from "./mainSeries";
import type { ChartColors } from "./theme";
import { TimeMap } from "./timeMap";
import { CHART_TYPE_NAMES } from "../panel/ChartTypeMenu";

function fakeCanvasCtx() {
  const ops: { op: string; args: unknown[] }[] = [];
  const ctx = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineJoin: "miter",
    lineCap: "butt",
    save: () => ops.push({ op: "save", args: [] }),
    restore: () => ops.push({ op: "restore", args: [] }),
    beginPath: () => ops.push({ op: "beginPath", args: [] }),
    closePath: () => ops.push({ op: "closePath", args: [] }),
    moveTo: (x: number, y: number) => ops.push({ op: "moveTo", args: [x, y] }),
    lineTo: (x: number, y: number) => ops.push({ op: "lineTo", args: [x, y] }),
    fill: () => ops.push({ op: "fill", args: [ctx.fillStyle] }),
    stroke: () => ops.push({ op: "stroke", args: [ctx.strokeStyle] }),
    setLineDash: (d: number[]) => ops.push({ op: "setLineDash", args: [d] }),
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, ops };
}

function fakeBitmapTarget(ctx: CanvasRenderingContext2D, width = 400, height = 200) {
  return {
    useBitmapCoordinateSpace: (fn: (scope: { context: CanvasRenderingContext2D; horizontalPixelRatio: number; verticalPixelRatio: number; bitmapSize: { width: number; height: number } }) => void) =>
      fn({ context: ctx, horizontalPixelRatio: 1, verticalPixelRatio: 1, bitmapSize: { width, height } }),
    useMediaCoordinateSpace: (fn: (scope: { context: CanvasRenderingContext2D; mediaSize: { width: number; height: number } }) => void) =>
      fn({ context: ctx, mediaSize: { width, height } }),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ChartView navigation, barcolor, scale margins, and custom series", () => {
  it("ChartNavigationController reports isAwayFromLatest, emits interactive on resetView(true), and preserves interactive across placing", () => {
    const rafs: (() => void)[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => { rafs.push(cb); return rafs.length; });
    vi.stubGlobal("cancelAnimationFrame", () => undefined);

    let currentRange = { from: 0, to: 105 };
    const rangeCbs: ((r: { from: number; to: number } | null) => void)[] = [];
    const timeScale = {
      getVisibleLogicalRange: () => currentRange,
      setVisibleLogicalRange: (next: { from: number; to: number }) => {
        currentRange = next;
        for (const cb of rangeCbs) cb(currentRange);
      },
      subscribeVisibleLogicalRangeChange: (cb: (r: { from: number; to: number } | null) => void) => rangeCbs.push(cb),
      unsubscribeVisibleLogicalRangeChange: () => undefined,
      options: () => ({ barSpacing: 8 }),
      applyOptions: () => undefined,
      width: () => 800,
    };
    const chart = {
      timeScale: () => timeScale,
      subscribeCrosshairMove: () => undefined,
      unsubscribeCrosshairMove: () => undefined,
    };
    const bars = {
      time: Array.from({ length: 100 }, (_, i) => (i + 1) * 60_000),
      closeTime: Array.from({ length: 100 }, (_, i) => (i + 2) * 60_000),
      open: Array(100).fill(10), high: Array(100).fill(12), low: Array(100).fill(9), close: Array(100).fill(11), volume: Array(100).fill(1),
    };
    const timeMap = new TimeMap(bars, { kind: "continuous", step: 60_000 });
    const element = { addEventListener: () => undefined, removeEventListener: () => undefined, clientWidth: 800 } as unknown as HTMLElement;
    const nav = new ChartNavigationController({
      element, chart: chart as never, getMain: () => ({} as never), getBars: () => bars,
      getTimeMap: () => timeMap, getType: () => "candles", getBox: () => null, getApplied: () => 100,
      getOrigin: () => 0, getPricePaneHeight: () => 200, setAutoScale: () => undefined,
    });

    expect(nav.isAwayFromLatest()).toBe(false);
    currentRange = { from: 10, to: 50 };
    expect(nav.isAwayFromLatest()).toBe(true);

    const seen: boolean[] = [];
    nav.onVisibleRange((_r, interactive) => seen.push(interactive));
    nav.resetView(false);
    expect(seen[seen.length - 1]).toBe(false);
    nav.resetView(true);
    expect(seen[seen.length - 1]).toBe(true);

    const token = nav.beginPlacing(null);
    nav.centerOn(bars.time[20]);
    nav.finishPlacing(token);
    rafs.pop()!();
    expect(seen[seen.length - 1]).toBe(true);
    nav.dispose();
  });

  it("ChartNavigationController projects synced real price when in view, hides horzLine otherwise, and restores on pointer enter", () => {
    const appliedOpts: unknown[] = [];
    const placed: [number, number][] = [];
    let cleared = 0;
    let crosshairCb: ((param: unknown) => void) | null = null;
    const listeners = new Map<string, EventListener>();
    const timeScale = {
      getVisibleLogicalRange: () => ({ from: 0, to: 10 }),
      setVisibleLogicalRange: () => undefined,
      subscribeVisibleLogicalRangeChange: () => undefined,
      unsubscribeVisibleLogicalRangeChange: () => undefined,
      options: () => ({ barSpacing: 8 }),
      applyOptions: () => undefined,
      width: () => 400,
    };
    const chart = {
      timeScale: () => timeScale,
      subscribeCrosshairMove: (cb: (param: unknown) => void) => { crosshairCb = cb; },
      unsubscribeCrosshairMove: () => undefined,
      applyOptions: (opts: unknown) => appliedOpts.push(opts),
      setCrosshairPosition: (price: number, time: number) => placed.push([price, time]),
      clearCrosshairPosition: () => { cleared += 1; },
    };
    const bars = {
      time: [1000, 2000, 3000],
      closeTime: [1999, 2999, 3999],
      open: [100, 105, 110], high: [106, 112, 115], low: [98, 102, 108], close: [104, 110, 112], volume: [1, 1, 1],
    };
    const main = {
      // Price 100..120 maps linearly onto y = 200..0 (paneHeight = 200).
      priceToCoordinate: (p: number) => 200 - (p - 100) * 10,
    };
    const timeMap = new TimeMap(bars, { kind: "continuous", step: 1000 });
    const element = {
      addEventListener: (type: string, fn: EventListener) => listeners.set(type, fn),
      removeEventListener: (type: string) => listeners.delete(type),
      clientWidth: 400,
    } as unknown as HTMLElement;
    let paneHeight = 200;
    const nav = new ChartNavigationController({
      element, chart: chart as never, getMain: () => main as never, getBars: () => bars,
      getTimeMap: () => timeMap, getType: () => "candles", getBox: () => null, getApplied: () => 3,
      getOrigin: () => 0, getPricePaneHeight: () => paneHeight, setAutoScale: () => undefined,
    });

    // 1. Same-symbol price inside pane: projects exact cursor price (107.5, NOT candle close 110), keeps horzLine visible.
    nav.showCrosshairAt(2000, { price: 107.5, hideHorzWithoutPrice: true });
    expect(placed[placed.length - 1]).toEqual([107.5, 2000]);
    expect(appliedOpts).toEqual([]);

    // 2. Different symbol (price: null): suppresses horzLine & label while placing vertical line at matching bar time.
    nav.showCrosshairAt(2000, { price: null, hideHorzWithoutPrice: true });
    expect(appliedOpts[appliedOpts.length - 1]).toEqual({ crosshair: { horzLine: { visible: false, labelVisible: false } } });
    expect(placed[placed.length - 1]).toEqual([110, 2000]);

    // 3. Same-symbol price outside pane (price 150 -> y = -300): stays suppressed without redundant applyOptions.
    const countBefore = appliedOpts.length;
    nav.showCrosshairAt(3000, { price: 150, hideHorzWithoutPrice: true });
    expect(appliedOpts.length).toBe(countBefore);
    expect(placed[placed.length - 1]).toEqual([112, 3000]);

    // 4. Pointer enters this chart: restores horzLine immediately.
    listeners.get("pointerenter")!(new Event("pointerenter"));
    expect(appliedOpts[appliedOpts.length - 1]).toEqual({ crosshair: { horzLine: { visible: true, labelVisible: true } } });

    // 5. Collapsed / unlaid-out price pane (paneHeight = 0, coord = 0 at price 120): must hide horzLine rather than falsely passing.
    paneHeight = 0;
    nav.showCrosshairAt(2000, { price: 120, hideHorzWithoutPrice: true });
    expect(appliedOpts[appliedOpts.length - 1]).toEqual({ crosshair: { horzLine: { visible: false, labelVisible: false } } });
    expect(placed[placed.length - 1]).toEqual([110, 2000]);
    paneHeight = 200;

    // 6. Plain showCrosshairAt(time) (used by LayerChart focusTime) restores horzLine and places at bar close.
    nav.showCrosshairAt(2000);
    expect(appliedOpts[appliedOpts.length - 1]).toEqual({ crosshair: { horzLine: { visible: true, labelVisible: true } } });
    expect(placed[placed.length - 1]).toEqual([110, 2000]);

    // 7. Suppress again then clear crosshair: also restores horzLine and clears position.
    nav.showCrosshairAt(2000, { price: null, hideHorzWithoutPrice: true });
    nav.showCrosshairAt(null);
    expect(cleared).toBe(1);
    expect(appliedOpts[appliedOpts.length - 1]).toEqual({ crosshair: { horzLine: { visible: true, labelVisible: true } } });

    // 8. Suppress again then real pointer crosshair event fires: restores horzLine.
    nav.showCrosshairAt(2000, { price: null, hideHorzWithoutPrice: true });
    crosshairCb!({ point: { x: 10, y: 20 }, logical: 1, time: 2000, paneIndex: 0, sourceEvent: {} });
    expect(appliedOpts[appliedOpts.length - 1]).toEqual({ crosshair: { horzLine: { visible: true, labelVisible: true } } });

    nav.dispose();
  });

  it("passes historicalUpdate=true for historical bars in repaintBars and protects hollow_candles and footprint canvas mode", () => {
    const updates: [unknown, boolean | undefined][] = [];
    const proto = ChartView.prototype as unknown as {
      point(index: number): Record<string, unknown>;
      repaintBars(start: number): void;
    };
    const ctx = {
      type: "hollow_candles",
      footprintCanvasActive: false,
      firstRow: 0,
      lastRow: 3,
      applied: 3,
      bars: {
        time: [1000, 2000, 3000],
        closeTime: [1999, 2999, 3999],
        open: [10, 20, 15],
        high: [15, 22, 18],
        low: [9, 14, 14],
        close: [14, 15, 17],
        volume: [1, 1, 1],
      },
      options: {
        colors: { clear: "rgba(0,0,0,0)", up: "#0f0", down: "#f00", series: ["#fff"] },
        box: null,
      },
      barColorSources: new Map([[{}, () => "#FFAA00"]]),
      barColorAt: () => "#FFAA00",
      main: { update: (pt: unknown, hist?: boolean) => updates.push([pt, hist]) },
      point: proto.point,
    };

    const rising = proto.point.call(ctx, 0);
    const falling = proto.point.call(ctx, 1);
    expect(rising.color).toBe("rgba(0,0,0,0)");
    expect(rising.borderColor).toBe("#FFAA00");
    expect(rising.wickColor).toBe("#FFAA00");
    expect(falling.color).toBe("#FFAA00");

    proto.repaintBars.call(ctx, 0);
    expect(updates.map(([, hist]) => hist)).toEqual([true, true, false]);

    ctx.type = "footprint";
    ctx.footprintCanvasActive = true;
    expect(proto.point.call(ctx, 0).color).toBeUndefined();
  });

  it("clamps non-negative equity scale margins and decides normal bar spacing restore", () => {
    const clamped = clampNonNegativeScaleMargins(0.10, 260, 0.1, 0.08, true);
    const bottomPrice = 0.10 - (260 - 0.10) * clamped.bottom / (1 - clamped.top - clamped.bottom);
    expect(bottomPrice).toBeGreaterThanOrEqual(-1e-9);
    expect(clampNonNegativeScaleMargins(170, 260, 0.1, 0.08, true).bottom).toBeCloseTo(0.08, 6);

    expect(shouldRestoreNormalBarSpacing(32, 6, true)).toBe(true);
    expect(shouldRestoreNormalBarSpacing(28, 6, false)).toBe(true);
    expect(shouldRestoreNormalBarSpacing(8, 6, false)).toBe(false);
  });

  it("wires HLC Area chart type and avoids stale bar.x outside visibleRange", () => {
    expect(CHART_TYPES).toContain("hlc_area");
    expect(CHART_TYPE_NAMES.hlc_area).toBeTruthy();

    const colors = {
      up: "#00aa00", down: "#aa0000", borderUp: "#00aa00", borderDown: "#aa0000",
      wickUp: "#00aa00", wickDown: "#aa0000", background: "#000000", text: "#ffffff",
      textMuted: "#888888", vertGrid: "#111", horzGrid: "#111", separator: "#222",
      crosshair: "#333", crosshairLabel: "#444", accent: "#666",
      handleFill: "#fff", series: ["#123456"], fontSize: 12, font: "sans-serif",
    } as ChartColors;
    const point = mainPoint("hlc_area", {
      time: [1000], closeTime: [2000], open: [10], high: [15], low: [8], close: [12], volume: [1],
    }, 0, colors, null) as { time: number; high: number; low: number; close: number };
    expect(point.high).toBe(15);
    expect(point.low).toBe(8);
    expect(point.close).toBe(12);

    const series = new HlcAreaSeries();
    expect(series.priceValueBuilder(point)).toEqual([15, 8, 12]);

    const bars = [
      { x: 99999, originalData: { time: 0, high: 20, low: 10, close: 15 } },
      { x: 100, originalData: { time: 60, high: 22, low: 12, close: 18 } },
      { x: 110, originalData: { time: 120, high: 24, low: 14, close: 19 } },
      { x: 99999, originalData: { time: 180, high: 26, low: 16, close: 21 } },
    ];
    series.update({ bars, barSpacing: 10, visibleRange: { from: 1, to: 3 } } as never, {
      ...series.defaultOptions(),
      highLineColor: "#0f0", lowLineColor: "#f00", closeLineColor: "#00f",
      areaTopColor: "rgba(0,255,0,0.2)", areaBottomColor: "rgba(255,0,0,0.2)", lineWidth: 2,
    });
    const { ctx, ops } = fakeCanvasCtx();
    series.renderer().draw(fakeBitmapTarget(ctx) as never, p => 100 - p);
    const xs = ops.filter(o => o.op === "moveTo" || o.op === "lineTo").map(o => (o.args as number[])[0]);
    expect(xs).not.toContain(99999);
    expect(xs).toContain(90);
    expect(xs).toContain(120);
  });

  it("keeps rectangles visible when zoomed inside them", () => {
    const figures = [{ type: "rect" as const, attrs: { x: -200, y: -100, width: 800, height: 600 } }];
    expect(onScreen(figures, [{ x: -200, y: -100 }, { x: 600, y: 500 }], 400, 300)).toBe(true);
    const outside = [{ type: "rect" as const, attrs: { x: -500, y: -500, width: 100, height: 100 } }];
    expect(onScreen(outside, [{ x: -500, y: -500 }, { x: -400, y: -400 }], 400, 300)).toBe(false);
  });
});

describe("BrokenLineSeries (linebr / areabr / steplinebr)", () => {
  it("breaks cleanly across na gaps without drawing bridging segments and safely computes boundary x", () => {
    const series = new BrokenLineSeries();
    const bars = [
      { x: 9999, originalData: { time: 0, value: 10, logical: 0 } },
      { x: 100, originalData: { time: 60, value: 12, logical: 1 } },
      { x: 110, originalData: { time: 120 } },
      { x: 120, originalData: { time: 180, value: 20, logical: 3 } },
      { x: 130, originalData: { time: 240, value: 22, logical: 4 } },
      { x: 9999, originalData: { time: 300, value: 25, logical: 5 } },
    ];
    series.update({ bars, barSpacing: 10, visibleRange: { from: 1, to: 5 } } as never, {
      ...series.defaultOptions(),
      mode: "linebr",
      color: "#00ff00",
      lineWidth: 2,
      lineStyle: LineStyle.Solid,
    });
    const { ctx, ops } = fakeCanvasCtx();
    series.renderer().draw(fakeBitmapTarget(ctx) as never, p => 100 - p);

    expect(ops.filter(o => o.op === "moveTo").map(o => o.args)).toEqual([[90, 90], [120, 80], [130, 78]]);
    expect(ops.filter(o => o.op === "lineTo").map(o => o.args)).toEqual([[100, 88], [130, 78], [140, 75]]);
    expect(areAdjacentBrokenPoints(bars[1].originalData as BrokenLinePoint, bars[3].originalData as BrokenLinePoint)).toBe(false);
    expect(safeBarX(bars, 0, 1, 5, 10)).toBe(90);
    expect(safeBarX(bars, 5, 1, 5, 10)).toBe(140);
  });

  it("renders steplinebr horizontal-then-vertical steps and areabr fills", () => {
    for (const mode of ["steplinebr", "areabr"] as const) {
      const series = new BrokenLineSeries();
      const bars = [
        { x: 100, originalData: { time: 0, value: 10, logical: 0 } },
        { x: 110, originalData: { time: 60, value: 20, logical: 1 } },
      ];
      series.update({ bars, barSpacing: 10, visibleRange: { from: 0, to: 2 } } as never, {
        ...series.defaultOptions(),
        mode,
        color: "#2962ff",
      });
      const { ctx, ops } = fakeCanvasCtx();
      series.renderer().draw(fakeBitmapTarget(ctx) as never, p => 100 - p);
      if (mode === "steplinebr") {
        expect(ops.filter(o => o.op === "lineTo").map(o => o.args)).toEqual([[110, 90], [110, 80]]);
      } else {
        expect(ops.some(o => o.op === "fill")).toBe(true);
      }
    }
  });
});

describe("left runway clamp and slot-anchored restore", () => {
  function harness(times: number[]) {
    const step = 60_000;
    const state = {
      bars: {
        time: times, closeTime: times.map(t => t + step),
        open: times.map(() => 10), high: times.map(() => 12), low: times.map(() => 9),
        close: times.map(() => 11), volume: times.map(() => 1),
      },
      range: { from: 0, to: 50 } as { from: number; to: number },
    };
    const rangeCbs: ((r: { from: number; to: number } | null) => void)[] = [];
    const timeScale = {
      getVisibleLogicalRange: () => state.range,
      setVisibleLogicalRange: (next: { from: number; to: number }) => {
        state.range = next;
        for (const cb of rangeCbs) cb(state.range);
      },
      subscribeVisibleLogicalRangeChange: (cb: (r: { from: number; to: number } | null) => void) => rangeCbs.push(cb),
      unsubscribeVisibleLogicalRangeChange: () => undefined,
      options: () => ({ barSpacing: 8 }),
      applyOptions: () => undefined,
      width: () => 800,
    };
    const chart = {
      timeScale: () => timeScale,
      subscribeCrosshairMove: () => undefined,
      unsubscribeCrosshairMove: () => undefined,
    };
    const element = { addEventListener: () => undefined, removeEventListener: () => undefined, clientWidth: 800 } as unknown as HTMLElement;
    const nav = new ChartNavigationController({
      element, chart: chart as never,
      getMain: () => ({} as never),
      getBars: () => state.bars,
      getTimeMap: () => new TimeMap(state.bars, { kind: "continuous", step }),
      getType: () => "candles", getBox: () => null,
      getApplied: () => state.bars.time.length,
      getOrigin: () => 0, getPricePaneHeight: () => 200, setAutoScale: () => undefined,
    });
    return { nav, state, rangeCbs };
  }

  it("clamps pan ranges at the runway wall (right edge stops at bar 1, width kept)", () => {
    const { nav, state, rangeCbs } = harness(Array.from({ length: 100 }, (_, i) => (i + 1) * 60_000));
    const seen: { from: number; to: number }[] = [];
    nav.onVisibleRange(r => { if (r) seen.push(r); });
    rangeCbs[0]({ from: -5000, to: -4800 });
    expect(state.range).toEqual({ from: -199, to: 1 });
    expect(seen.some(r => r.from === -5000)).toBe(false);
    nav.dispose();
  });

  it("restores a runway view by slot delta when earlier bars prepend", () => {
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    const step = 60_000, first = 10_000_000;
    const times = Array.from({ length: 180 }, (_, i) => first + (i - 80) * step);
    const { nav, state } = harness(times);
    const keep = {
      following: false, right: 0, width: 50,
      from: first - 30 * step, slotOffset: -30, anchorTime: first,
    };
    expect(nav.restoredFrom(keep)).toBe(50);
    nav.restoreWindow(keep);
    expect(state.range).toEqual({ from: 50, to: 100 });
    expect(nav.restoredFrom({ ...keep, anchorTime: 999 })).toBeNull();
    nav.dispose();
  });

  it("anchors a view that reaches the newest bar by slot when the window prepends older bars", () => {
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    const step = 60_000, first = 10_000_000;
    const times = Array.from({ length: 180 }, (_, i) => first + (i - 80) * step);
    const { nav, state } = harness(times);
    // At max zoom-out the visible span is wider than the window: a head-pinned view (from -40, 250 slots wide) reaches
    // past the newest bar, which reads as "following" (right = 179 - 210 = -31).
    const keep = {
      following: true, right: -31, width: 250,
      from: first - 40 * step, slotOffset: -40, anchorTime: times[50],
    };
    // Slot anchoring keeps the bars the user sees: the old first bar is at index 50 in the prepended window. A view that
    // reaches past the newest bar is slot-anchored even when nothing was prepended (right margin < 0 would drag it right).
    expect(nav.restoredFrom(keep)).toBe(10);
    expect(nav.restoredFrom(keep, true)).toBe(10);
    nav.restoreWindow(keep, true);
    expect(state.range).toEqual({ from: 10, to: 260 });
    nav.restoreWindow(keep);
    expect(state.range).toEqual({ from: 10, to: 260 });
    // A view that really follows the newest bar (right margin >= 0) still keeps that margin across a plain replacement.
    const following = { ...keep, right: 2 };
    expect(nav.restoredFrom(following)).toBeNull();
    nav.restoreWindow(following);
    expect(state.range).toEqual({ from: 179 - 2 - 250, to: 179 - 2 });
    nav.dispose();
  });

  it("restores the newest bars, never a range past the window, when the window dropped the view's bars", () => {
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    const step = 60_000, first = 10_000_000;
    const times = Array.from({ length: 120 }, (_, i) => first + i * step);
    const { nav, state } = harness(times);
    // The view sat far ahead of this window (a forward slide dropped its bars): the restored slot is past the last bar.
    const keep = { following: false, right: 0, width: 50, from: first, slotOffset: 500, anchorTime: first };
    expect(nav.restoredFrom(keep)).toBe(500);
    nav.restoreWindow(keep);
    expect(state.range).toEqual({ from: 69, to: 119 });
    nav.dispose();
  });
});

const WINDOW_STEP = 60_000;
const WINDOW_START = 1_000_000_000;

function windowBars(count: number) {
  return {
    time: Array.from({ length: count }, (_, index) => WINDOW_START + index * WINDOW_STEP),
    closeTime: Array.from({ length: count }, (_, index) => WINDOW_START + (index + 1) * WINDOW_STEP),
    open: Array(count).fill(10), high: Array(count).fill(12), low: Array(count).fill(9),
    close: Array(count).fill(11), volume: Array(count).fill(1),
  };
}

/** Rows older than everything the bars hold, inserted at index 0 in place (a stream prepend). */
function prependRows(bars: ReturnType<typeof windowBars>, count: number): void {
  const earliest = bars.time[0];
  const times = Array.from({ length: count }, (_, index) => earliest - (count - index) * WINDOW_STEP);
  bars.time.unshift(...times);
  bars.closeTime.unshift(...times.map(time => time + WINDOW_STEP));
  for (const column of [bars.open, bars.high, bars.low, bars.close, bars.volume]) column.unshift(...Array(count).fill(column[0]));
}

const WINDOW_PROTO = ChartView.prototype as unknown as {
  point(index: number): { time: number } & Record<string, unknown>;
  allPoints(): { time: number }[];
  syncMainPriceLineColor(): void;
  extendFuture(): void;
  setSeriesWindow(first: number, last: number): void;
  notifyWindow(): void;
  flushWindowListeners(): void;
  layoutAxis(fromRow: number, toRow: number, first: number, last: number): void;
  reanchor(fromRow: number, toRow: number): void;
  placeWindowRows(fromRow: number, toRow: number, following: boolean): void;
  placeWindow(from: number, to: number, following: boolean): void;
  placeWindowFromView(): void;
  axisNeedsRefresh(fromRow: number, toRow: number): boolean;
  onAxis(row: number): boolean;
  clampToAxis(row: number): number;
  projectionEnd(extra?: number): number;
  barsShifted(prepended: number, droppedBefore: number, droppedAfter: number): void;
  flushBars(): void;
  originChanged(): void;
  toLogical(row: number): number;
  toRow(logical: number): number;
};

/** A ChartView with the engine replaced by recorders: the window and axis methods only read the bars, the visible range
    and the nav, so the whole placement can run on the prototype without a canvas. The whitespace is primed once, so a
    test that asserts "no series data written" means it for its own action. */
function windowHarness(options: {
  count?: number; firstRow?: number; lastRow?: number; applied?: number; originRow?: number; axisEnd?: number; snapshot?: boolean;
  range?: { from: number; to: number }; following?: boolean; bars?: ReturnType<typeof windowBars>;
} = {}) {
  const bars = options.bars ?? windowBars(options.count ?? 1000);
  const applied = options.applied ?? bars.time.length;
  const state = {
    range: { ...(options.range ?? { from: 450, to: 550 }) },
    following: options.following ?? false,
    shifts: [] as number[],
  };
  const mainData: { time: number }[][] = [];
  const updates: [{ time: number }, boolean][] = [];
  // "Next frame" tasks: the follower write is queued here and only runs when the test says the frame came.
  const frameTasks = new Set<() => void>();
  const whitespaceData: { time: number }[][] = [];
  const appliedOptions: Record<string, unknown>[] = [];
  const model = {
    bars,
    applied,
    originRow: options.originRow ?? 0,
    axisEnd: options.axisEnd ?? applied,
    firstRow: options.firstRow ?? 400,
    lastRow: options.lastRow ?? 600,
    reanchoring: false,
    options: {
      colors: {
        clear: "rgba(0,0,0,0)", up: "#0f0", down: "#f00", series: ["#fff"],
        borderUp: "#0f0", borderDown: "#f00", wickUp: "#0f0", wickDown: "#f00",
      },
      box: null as number | null,
      snapshot: options.snapshot === true,
    },
    future: { kind: "continuous" as const, step: WINDOW_STEP },
    type: "candles",
    footprintCanvasActive: false,
    timeMap: new TimeMap(bars, { kind: "continuous", step: WINDOW_STEP }),
    whitespaceKey: "",
    whitespaceTimes: [] as number[],
    mainPriceLineColor: "",
    barColorSources: new Map<object, (index: number) => string | null>(),
    windowListeners: new Set<() => void>(),
    notificationPending: false,
    schedule: (task: () => void) => { frameTasks.add(task); },
    chart: {
      timeScale: () => ({
        getVisibleLogicalRange: () => state.range,
        setVisibleLogicalRange: (next: { from: number; to: number }) => { state.range = next; },
      }),
    },
    nav: {
      isFollowing: () => state.following,
      shift: (count: number) => {
        state.shifts.push(count);
        state.range = { from: state.range.from + count, to: state.range.to + count };
      },
    },
    main: {
      setData: (data: { time: number }[]) => { mainData.push(data); },
      update: (point: { time: number }, historical?: boolean) => { updates.push([point, historical === true]); },
      applyOptions: (update: Record<string, unknown>) => { appliedOptions.push(update); },
    },
    whitespace: { setData: (data: { time: number }[]) => { whitespaceData.push(data); } },
    overlays: { redrawDrawingLayers: () => undefined },
  };
  Object.assign(model, {
    point: WINDOW_PROTO.point,
    allPoints: WINDOW_PROTO.allPoints,
    syncMainPriceLineColor: WINDOW_PROTO.syncMainPriceLineColor,
    extendFuture: WINDOW_PROTO.extendFuture,
    setSeriesWindow: WINDOW_PROTO.setSeriesWindow,
    notifyWindow: WINDOW_PROTO.notifyWindow,
    flushWindowListeners: WINDOW_PROTO.flushWindowListeners,
    layoutAxis: WINDOW_PROTO.layoutAxis,
    reanchor: WINDOW_PROTO.reanchor,
    placeWindowRows: WINDOW_PROTO.placeWindowRows,
    placeWindow: WINDOW_PROTO.placeWindow,
    placeWindowFromView: WINDOW_PROTO.placeWindowFromView,
    axisNeedsRefresh: WINDOW_PROTO.axisNeedsRefresh,
    onAxis: WINDOW_PROTO.onAxis,
    clampToAxis: WINDOW_PROTO.clampToAxis,
    projectionEnd: WINDOW_PROTO.projectionEnd,
    toLogical: WINDOW_PROTO.toLogical,
    toRow: WINDOW_PROTO.toRow,
    barsShifted: WINDOW_PROTO.barsShifted,
    flushBars: WINDOW_PROTO.flushBars,
    originChanged: WINDOW_PROTO.originChanged,
  });
  WINDOW_PROTO.extendFuture.call(model);
  mainData.length = 0;
  whitespaceData.length = 0;
  const runFrame = () => {
    const tasks = [...frameTasks];
    frameTasks.clear();
    for (const task of tasks) task();
  };
  return { model, state, mainData, updates, whitespaceData, appliedOptions, bars, runFrame, frameTasks };
}

describe("deferred follower write (T4)", () => {
  // The window move writes the main series at once; the series that follow the window (indicators, comparisons) take the
  // same rows on the next frame, so one move never costs one long frame.
  const place = (model: ReturnType<typeof windowHarness>["model"]) =>
    WINDOW_PROTO.placeWindowFromView.call(model as unknown as ChartView);

  it("gives the followers their rows on the next frame, not in the frame that moves the main series", () => {
    const { model, mainData, frameTasks, runFrame } = windowHarness();
    const written: number[] = [];
    model.windowListeners.add(() => { written.push(model.firstRow); });
    place(model);
    expect(mainData).toHaveLength(1);
    expect(written).toEqual([]);
    expect(frameTasks.size).toBe(1);
    runFrame();
    expect(written).toEqual([model.firstRow]);
    expect(frameTasks.size).toBe(0);
  });

  it("coalesces window moves within one frame into a single follower write", () => {
    const { model, state, frameTasks, runFrame } = windowHarness();
    let calls = 0;
    model.windowListeners.add(() => { calls += 1; });
    place(model);
    state.range = { from: 700, to: 800 };
    place(model);
    expect(calls).toBe(0);
    expect(frameTasks.size).toBe(1);
    runFrame();
    expect(calls).toBe(1);
  });

  it("writes the followers at once in snapshot mode, whose canvas is read before another frame", () => {
    const { model, frameTasks } = windowHarness({ snapshot: true });
    let calls = 0;
    model.windowListeners.add(() => { calls += 1; });
    place(model);
    expect(calls).toBe(1);
    expect(frameTasks.size).toBe(0);
  });
});
describe("two-sided series window (T2)", () => {
  it("holds at most three visible spans of rows, whatever the resident window", () => {
    for (const span of [1, 4.5, 200, 1_000, 10_000]) {
      for (const resident of [500, 3_000, 100_000]) {
        const from = resident / 2, to = from + span;
        const { first, last } = seriesWindow(from, to, resident, false);
        const rows = last - first;
        expect(rows).toBeGreaterThan(0);
        expect(rows).toBeLessThanOrEqual(Math.min(resident, 3 * span));
        expect(first).toBeGreaterThanOrEqual(0);
        expect(last).toBeLessThanOrEqual(resident);
      }
    }
    // The acceptance numbers: a normal view holds ~600 rows, today's maximum zoom-out 30,000, independent of history.
    expect(seriesWindow(40_000, 40_200, 100_000, false)).toEqual({ first: 39_801, last: 40_401 });
    expect(seriesWindow(40_000, 50_000, 100_000, false)).toEqual({ first: 30_001, last: 60_001 });
    const small = seriesWindow(40_000, 40_200, 900, false);
    expect(small.last - small.first).toBeLessThanOrEqual(900);
  });

  it("follows the newest bar with no right margin, and pans away with one visible span of rows right of the view", () => {
    const following = seriesWindow(9_800, 9_999, 10_000, true);
    expect(following).toEqual({ first: 9_601, last: 10_000 });
    // One visible span of rows on the right until the newest row is closer than that.
    expect(seriesWindow(9_800, 9_999, 10_000, false)).toEqual({ first: 9_601, last: 10_000 });
    expect(seriesWindow(6_000, 6_200, 10_000, false)).toEqual({ first: 5_801, last: 6_401 });
    // A view wider than the window (round 10) keeps all of it and no phantom margin: the window cannot grow that way.
    const wide = seriesWindow(-40, 210, 180, true);
    expect(wide).toEqual({ first: 0, last: 180 });
  });

  it("moves the window only once the view comes within half the slack of an edge or twice the slack past one", () => {
    const inside = (from: number, to: number, first: number, last: number, rows: number) =>
      windowNeedsRefresh(from, to, rows, first, last);
    // A window just built around the view stays: no setData on the next range event.
    const window = seriesWindow(6_000, 6_200, 10_000, false);
    expect(inside(6_000, 6_200, window.first, window.last, 10_000)).toBe(false);
    // Panned a whole slack left: another pan would leave the series behind, so it moves.
    expect(inside(5_000, 5_200, window.first, window.last, 10_000)).toBe(true);
    // Panned far right of the window (two slacks past its end).
    expect(inside(8_000, 8_200, window.first, window.last, 10_000)).toBe(true);
    // A window pinned at the bars' start cannot move further left, and a following window with the newest row in it stays.
    expect(inside(0, 200, 0, 601, 10_000)).toBe(false);
    const pinned = seriesWindow(9_800, 9_999, 10_000, true);
    expect(inside(9_800, 9_999, pinned.first, pinned.last, 10_000)).toBe(false);
    // While following the newest row must be in the window.
    expect(inside(9_800, 9_999, 8_000, 9_500, 10_000)).toBe(true);
  });

  it("keeps the newest-bar labels off the series: the last price label is the feed's newest bar", () => {
    const series = { lastValueData: () => ({ noData: false, price: 999, color: "#abcdef" }) } as never;
    const bars = windowBars(3);
    bars.close[2] = 42;
    expect(lastPriceLabel(series, bars, "#fff")).toEqual([{ price: 42, color: "#abcdef" }]);
    // A series still swapping in has no last value: the newest bar's price takes the main line's colour.
    const empty = { lastValueData: () => ({ noData: true, price: 0, color: "#000" }) } as never;
    expect(lastPriceLabel(empty, bars, "#fff")).toEqual([{ price: 42, color: "#fff" }]);
    expect(lastPriceLabel(series, windowBars(0), "#fff")).toEqual([]);
  });

  it("colours the last price line by the feed's newest bar, which the right-side window can leave out", () => {
    const { model, appliedOptions, bars } = windowHarness({ count: 600, firstRow: 100, lastRow: 500, applied: 600 });
    bars.close[599] = 20;
    bars.close[499] = 9;
    model.type = "footprint";
    model.footprintCanvasActive = true;
    WINDOW_PROTO.syncMainPriceLineColor.call(model as unknown as ChartView);
    // The newest bar rose, the window's last bar fell: the line takes the newest bar's colour.
    expect(appliedOptions.at(-1)).toEqual({ priceLineColor: "#0f0" });
  });

  it("keeps the series, the axis and the logical range when a prepend lands entirely before the axis", () => {
    const bars = windowBars(20_000);
    const window = seriesWindow(15_300, 15_500, 20_000, false);
    const { model, state, mainData, whitespaceData, bars: live } = windowHarness({
      bars, firstRow: window.first, lastRow: window.last, applied: 20_000,
      // A bounded axis around the window: the window's first row at the origin, and the end one lead past the
      // view's last row (from 463 to 663 plus the 64-row lead), exactly as layoutAxis() builds it.
      originRow: window.first, axisEnd: window.last + 128,
      range: { from: 463, to: 663 }, following: false,
    });
    const origin = model.originRow, axisEnd = model.axisEnd;
    prependRows(live, 10_000);
    model.barsShifted(10_000, 0, 0);
    // The origin and the window take the prepended rows: the same bars keep the same logical range, and neither series is
    // written at all — the axis' times did not change (design §2.3: prepend entirely before the axis).
    expect(state.shifts).toEqual([]);
    expect(model.applied).toBe(30_000);
    expect(model.originRow).toBe(origin + 10_000);
    expect(model.axisEnd).toBe(axisEnd + 10_000);
    expect(model.firstRow).toBe(window.first + 10_000);
    expect(model.lastRow).toBe(window.last + 10_000);
    expect(state.range).toEqual({ from: 463, to: 663 });
    expect(mainData).toEqual([]);
    expect(whitespaceData).toEqual([]);
  });

  it("keeps the bars on screen when a backfill page arrives at the wall (WS-29 B1)", () => {
    // The engine's rows under the view moved with the prepended page; the origin takes the same rows out and the axis is
    // re-anchored by that row range, so the bars stay where they are on screen and the formerly blank slots hold the page.
    const bars = windowBars(1_000);
    const { model, state, bars: live } = windowHarness({
      bars, firstRow: 0, lastRow: 900, applied: 990, range: { from: -30, to: 70 }, following: false,
    });
    const firstBar = live.time[0];
    prependRows(live, 100);
    model.barsShifted(100, 0, 0);
    expect(state.shifts).toEqual([]);
    // 30 rows left of the view before the prepend, the same 30 rows after: the same bar sits there.
    const screenRow = (offset: number) => live.time[model.originRow + Math.floor(state.range.from) + offset];
    expect(screenRow(30)).toBe(firstBar);
    expect(screenRow(0)).toBe(live.time[70]);
    expect(model.originRow + state.range.from).toBe(70);
  });

  it("keeps following the newest bar when the budget evicts its tail", () => {
    const bars = windowBars(1_000);
    const open = seriesWindow(950, 999, 1_000, true);
    const { model, state, bars: live } = windowHarness({
      bars, firstRow: open.first, lastRow: open.last, applied: 1_000,
      range: { from: 950, to: 999 }, following: true,
    });
    prependRows(live, 500);
    for (const column of [live.time, live.closeTime, live.open, live.high, live.low, live.close, live.volume]) column.splice(column.length - 100, 100);
    model.barsShifted(500, 0, 100);
    // The view moves to the newest surviving row in one step (+500 prepended, -100 evicted): no separate nav shift, so
    // nothing can be corrected twice.
    expect(state.shifts).toEqual([]);
    expect(model.originRow + state.range.to).toBe(1_399);
    expect(model.originRow + state.range.from).toBe(1_350);
  });

  it("moves to a disjoint window without handing the whitespace an inverted range (ascending times only)", () => {
    const bars = windowBars(10_000);
    const { model, whitespaceData } = windowHarness({
      bars, firstRow: 400, lastRow: 600, applied: 10_000, range: { from: 450, to: 550 }, following: false,
    });
    // A jump far past the current window (reset view, go to date, a keep-centre switch, jump to latest): the new window
    // shares no row with the old one. Every setData the whitespace gets must still be strictly ascending — Lightweight
    // Charts asserts it in development builds and the scale is built from it.
    model.placeWindow(6_000, 6_200, false);
    expect(whitespaceData.length).toBeGreaterThan(0);
    for (const data of whitespaceData) {
      for (let index = 1; index < data.length; index++) expect(data[index].time).toBeGreaterThan(data[index - 1].time);
    }
    // And the window did move to the new range.
    expect(model.firstRow).toBeGreaterThan(5_000);
    expect(model.lastRow).toBeGreaterThan(model.firstRow);
  });

  it("applies the rows when a prepend enters the window, keeping the slot (round-10 zoom-out regression)", () => {
    // A head-pinned view wider than the window at max zoom-out: the window is pinned at row 0, so older rows land inside it.
    const bars = windowBars(180);
    const { model, state, mainData } = windowHarness({
      bars, firstRow: 0, lastRow: 180, applied: 180, range: { from: -40, to: 210 }, following: true,
    });
    prependRows(bars, 500);
    model.barsShifted(500, 0, 0);
    // The window rows moved with the page (so no series data is set again); the axis is rebuilt around them and the view
    // re-anchored by its global rows: the bars stay where they are on screen.
    expect(state.shifts).toEqual([]);
    expect(model.applied).toBe(680);
    expect(model.firstRow).toBe(500);
    expect(model.lastRow).toBe(680);
    expect(model.originRow).toBe(396);
    expect(model.originRow + state.range.from).toBe(460);
    expect(model.originRow + state.range.to).toBe(710);
    expect(mainData).toEqual([]);
  });

  it("grows the right margin only when the user pans away and returns to zero when they follow again", () => {
    const bars = windowBars(10_000);
    const open = seriesWindow(9_950, 9_999, 10_000, true);
    const { model, state } = windowHarness({
      bars, firstRow: open.first, lastRow: open.last, applied: 10_000, range: { from: 9_950, to: 9_999 }, following: true,
    });
    expect(model.lastRow).toBe(model.applied);
    // Panned back into history: the series now carries rows to the right of the view (two visible spans) and no rebuild
    // on the next pan inside that band.
    state.following = false;
    state.range = { from: 6_000, to: 6_500 };
    model.placeWindow(state.range.from, state.range.to, false);
    expect(model.lastRow).toBeLessThan(model.applied);
    expect(model.lastRow - 1 - state.range.to).toBeGreaterThan(0);
    const away = model.lastRow;
    // A pan inside the band does not move the window: no setData until the view nears an edge.
    state.range = { from: 6_100, to: 6_600 };
    expect(windowNeedsRefresh(state.range.from, state.range.to, model.applied, model.firstRow, model.lastRow)).toBe(false);
    expect(model.lastRow).toBe(away);
    // Scrolled back to the newest bar: the right margin is gone again (last row = newest row).
    state.following = true;
    state.range = { from: 9_960, to: 9_999 };
    model.placeWindow(state.range.from, state.range.to, true);
    expect(model.lastRow).toBe(model.applied);
  });

  it("keeps the right margin at zero when a bar is appended while following", () => {
    const bars = windowBars(1_000);
    const open = seriesWindow(950, 999, 1_000, true);
    const { model, state, mainData, updates } = windowHarness({
      bars, firstRow: open.first, lastRow: open.last, applied: 1_000, range: { from: 950, to: 999 }, following: true,
    });
    bars.time.push(WINDOW_START + 1_000 * WINDOW_STEP);
    bars.closeTime.push(bars.time[bars.time.length - 1] + WINDOW_STEP);
    for (const column of [bars.open, bars.high, bars.low, bars.close, bars.volume]) column.push((column as number[])[0]);
    model.flushBars();
    expect(model.applied).toBe(1_001);
    expect(model.lastRow).toBe(1_001);
    expect(model.lastRow).toBe(model.applied);
    expect(mainData).toEqual([]);
    expect(state.shifts).toEqual([1]);
    expect(updates.at(-1)![0].time).toBe(bars.time[bars.time.length - 1]);
  });
});

describe("two-sided series window: budget drops", () => {
  it("drops the oldest rows under a panned view by moving its window, without new series data", () => {
    const bars = windowBars(3_000);
    const open = seriesWindow(1_500, 1_800, 3_000, false);
    const { model, state, mainData, whitespaceData, bars: live } = windowHarness({
      bars, firstRow: open.first, lastRow: open.last, applied: 3_000, originRow: 500,
      range: { from: 1_000, to: 1_300 }, following: false,
    });
    for (const column of [live.time, live.closeTime, live.open, live.high, live.low, live.close, live.volume]) column.splice(0, 500);
    model.barsShifted(0, 500, 0);
    // The origin and the rows both move back by 500: the same bars keep the same logical range, no series data changes.
    expect(state.shifts).toEqual([]);
    expect(model.applied).toBe(2_500);
    expect(model.originRow).toBe(0);
    // The origin went back as far as the rows did (0 here), so the same bars keep exactly the same logical range.
    expect(state.range).toEqual({ from: 1_000, to: 1_300 });
    expect(model.firstRow).toBe(open.first - 500);
    expect(model.lastRow).toBe(open.last - 500);
    expect(mainData).toEqual([]);
    expect(whitespaceData).toEqual([]);
  });

  it("takes the newest rows out of a following window and keeps following the newest surviving bar", () => {
    const bars = windowBars(1_000);
    const open = seriesWindow(950, 999, 1_000, true);
    const { model, state, mainData, bars: live } = windowHarness({
      bars, firstRow: open.first, lastRow: open.last, applied: 1_000,
      range: { from: 950, to: 999 }, following: true,
    });
    // A prepend page arrives while the budget evicts the newest 100 closed rows (no forming bar in this harness).
    prependRows(live, 500);
    for (const column of [live.time, live.closeTime, live.open, live.high, live.low, live.close, live.volume]) column.splice(column.length - 100, 100);
    model.barsShifted(500, 0, 100);
    // Following moves with the newest surviving bar in one step, and the newest row is still the series' last row.
    expect(state.shifts).toEqual([]);
    expect(model.applied).toBe(1_400);
    expect(model.lastRow).toBe(1_400);
    expect(model.lastRow).toBe(model.applied);
    expect(model.originRow + state.range.to).toBe(1_399);
    expect(mainData.at(-1)?.at(-1)?.time ?? live.time[1_399]).toBe(live.time[1_399]);
  });
});

describe("bounded axis life cycle (design §2.3)", () => {
  it("rebuilds the axis around a pan that left its lead and keeps the bars on screen", () => {
    const bars = windowBars(10_000);
    const window = seriesWindow(5_000, 5_200, 10_000, false);
    const { model, state, mainData, whitespaceData } = windowHarness({
      bars, firstRow: window.first, lastRow: window.last, applied: 10_000,
      originRow: window.first - 64, axisEnd: window.last,
      range: { from: 5_000 - (window.first - 64), to: 5_200 - (window.first - 64) }, following: false,
    });
    const originBefore = model.originRow;
    // Pan far right: the view leaves the axis end, so the axis has to be rebuilt around it.
    const target = { from: 8_500, to: 8_700 };
    state.range = { from: target.from - originBefore, to: target.to - originBefore };
    model.placeWindow(state.range.from, state.range.to, false);
    // The axis moved with the view, the same rows stay under it, and the window was set again once.
    expect(model.originRow).toBeGreaterThan(originBefore);
    expect(model.originRow + state.range.from).toBe(target.from);
    expect(model.originRow + state.range.to).toBe(target.to);
    expect(whitespaceData.length).toBeGreaterThan(0);
    expect(mainData).toHaveLength(1);
  });

  it("moves the window and its axis head with a pan, writing the window once and no new whitespace rows", () => {
    const bars = windowBars(10_000);
    const window = seriesWindow(5_000, 5_200, 10_000, false);
    const origin = window.first;
    const { model, state, mainData, whitespaceData } = windowHarness({
      bars, firstRow: window.first, lastRow: window.last, applied: 10_000,
      originRow: origin, axisEnd: window.last,
      range: { from: 5_000 - origin, to: 5_200 - origin }, following: false,
    });
    // A pan inside the window's slack moves the window (the axis is the window it carries, so its head moves too).
    const target = { from: 5_250, to: 5_450 };
    state.range = { from: target.from - origin, to: target.to - origin };
    model.placeWindow(state.range.from, state.range.to, false);
    expect(model.originRow).toBe(model.firstRow);
    expect(model.originRow + state.range.from).toBe(target.from);
    expect(model.originRow + state.range.to).toBe(target.to);
    // The whitespace holds the same future slots (the newest bar did not move), so it is not written again.
    expect(whitespaceData).toEqual([]);
    expect(mainData).toHaveLength(1);
  });

  it("keeps every row on the axis in snapshot mode", () => {
    const bars = windowBars(10_000);
    const window = seriesWindow(5_000, 5_200, 10_000, false);
    const origin = window.first;
    const { model, whitespaceData } = windowHarness({
      bars, firstRow: window.first, lastRow: window.last, applied: 10_000, snapshot: true,
      originRow: origin, axisEnd: window.last,
      range: { from: 5_000 - origin, to: 5_200 - origin }, following: false,
    });
    model.placeWindow(5_000 - origin, 5_200 - origin, false);
    // Export/snapshot keeps every row on the scale: origin 0, the axis on the whole history, and the whitespace carrying
    // every row outside the window (the future slots are left out, as before).
    expect(model.originRow).toBe(0);
    expect(model.axisEnd).toBe(10_000);
    expect(whitespaceData.every(data => data.length === 10_000 - (model.lastRow - model.firstRow))).toBe(true);
    expect(model.whitespaceTimes[0]).toBe(bars.time[0]);
    expect(model.whitespaceTimes.length).toBe(10_000 - (model.lastRow - model.firstRow));
    expect(model.whitespaceTimes.at(-1)).toBe(bars.time[9_999]);
  });

  it("grows the axis tail with a bar appended while following, without moving the origin", () => {
    const bars = windowBars(1_000);
    const open = seriesWindow(950, 999, 1_000, true);
    const { model, state } = windowHarness({
      bars, firstRow: open.first, lastRow: open.last, applied: 1_000,
      originRow: open.first - 64, axisEnd: 1_000, range: { from: 950 - (open.first - 64), to: 999 - (open.first - 64) }, following: true,
    });
    const originBefore = model.originRow;
    bars.time.push(WINDOW_START + 1_000 * WINDOW_STEP);
    bars.closeTime.push(bars.time[bars.time.length - 1] + WINDOW_STEP);
    for (const column of [bars.open, bars.high, bars.low, bars.close, bars.volume]) column.push((column as number[])[0]);
    model.flushBars();
    expect(model.originRow).toBe(originBefore);
    expect(model.axisEnd).toBe(1_001);
    expect(model.lastRow).toBe(1_001);
    expect(state.shifts).toEqual([1]);
  });
});
