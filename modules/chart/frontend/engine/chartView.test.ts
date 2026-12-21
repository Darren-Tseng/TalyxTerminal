import { afterEach, describe, expect, it, vi } from "vitest";
import { LineStyle } from "lightweight-charts";
import { BrokenLineSeries, areAdjacentBrokenPoints, safeBarX, type BrokenLinePoint } from "./brokenLine";
import { ChartView, UNION_AXIS_SPANS, clampNonNegativeScaleMargins, seriesWindow, shouldRestoreNormalBarSpacing, unionAxisWithinCap, windowNeedsRefresh } from "./ChartView";
import { FUTURE_AHEAD, crosshairVisibilityFor, cursorModeOf, effectiveCrosshairOptions } from "./chartViewScale";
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

  it("cursor modes map to crosshair line/label visibility, OS pointer hiding and the dot overlay", () => {
    expect(cursorModeOf("dot")).toBe("dot");
    expect(cursorModeOf("arrow")).toBe("arrow");
    expect(cursorModeOf("bogus")).toBe("crosshair");
    expect(cursorModeOf(undefined)).toBe("crosshair");
    expect(crosshairVisibilityFor("crosshair")).toEqual({
      vertLine: { visible: true, labelVisible: true }, horzLine: { visible: true, labelVisible: true }, hidesPointer: true, dot: false, centerCross: true,
    });
    expect(crosshairVisibilityFor("horizontal")).toEqual({
      vertLine: { visible: false, labelVisible: false }, horzLine: { visible: true, labelVisible: true }, hidesPointer: true, dot: false, centerCross: false,
    });
    expect(crosshairVisibilityFor("vertical")).toEqual({
      vertLine: { visible: true, labelVisible: true }, horzLine: { visible: false, labelVisible: false }, hidesPointer: true, dot: false, centerCross: false,
    });
    expect(crosshairVisibilityFor("dot")).toEqual({
      vertLine: { visible: false, labelVisible: false }, horzLine: { visible: false, labelVisible: false }, hidesPointer: true, dot: true, centerCross: false,
    });
    expect(crosshairVisibilityFor("arrow")).toEqual({
      vertLine: { visible: false, labelVisible: false }, horzLine: { visible: false, labelVisible: false }, hidesPointer: false, dot: false, centerCross: false,
    });
    // Synced-crosshair suppression only hides the horizontal line; it never re-shows a line the mode hides.
    expect(effectiveCrosshairOptions("horizontal", true).horzLine).toEqual({ visible: false, labelVisible: false });
    expect(effectiveCrosshairOptions("horizontal", true).vertLine).toEqual({ visible: false, labelVisible: false });
    expect(effectiveCrosshairOptions("vertical", false).horzLine).toEqual({ visible: false, labelVisible: false });
    expect(effectiveCrosshairOptions("vertical", false).vertLine).toEqual({ visible: true, labelVisible: true });
  });

  it("keeps mode-hidden crosshair lines hidden across pointer moves and synced-crosshair suppression, then restores them", () => {
    const appliedOpts: unknown[] = [];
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
      setCrosshairPosition: () => undefined,
      clearCrosshairPosition: () => undefined,
    };
    const bars = {
      time: [1000, 2000, 3000],
      closeTime: [1999, 2999, 3999],
      open: [100, 105, 110], high: [106, 112, 115], low: [98, 102, 108], close: [104, 110, 112], volume: [1, 1, 1],
    };
    const main = { priceToCoordinate: (p: number) => 200 - (p - 100) * 10 };
    const timeMap = new TimeMap(bars, { kind: "continuous", step: 1000 });
    const element = {
      addEventListener: (type: string, fn: EventListener) => listeners.set(type, fn),
      removeEventListener: (type: string) => listeners.delete(type),
      clientWidth: 400,
    } as unknown as HTMLElement;
    const nav = new ChartNavigationController({
      element, chart: chart as never, getMain: () => main as never, getBars: () => bars,
      getTimeMap: () => timeMap, getType: () => "candles", getBox: () => null, getApplied: () => 3,
      getOrigin: () => 0, getPricePaneHeight: () => 200, setAutoScale: () => undefined,
    });

    // Horizontal cursor: only the vertical line goes away (the horizontal line was already shown).
    nav.setCursorMode("horizontal");
    expect(appliedOpts).toEqual([{ crosshair: { vertLine: { visible: false, labelVisible: false } } }]);
    // Pointer enters and moves: the hidden vertical line must stay hidden.
    listeners.get("pointerenter")!(new Event("pointerenter"));
    crosshairCb!({ point: { x: 10, y: 20 }, logical: 1, time: 2000, paneIndex: 0, sourceEvent: {} });
    expect(appliedOpts).toHaveLength(1);

    // Vertical cursor: vertical line returns, horizontal line is hidden; synced crosshair without a price keeps it hidden.
    nav.setCursorMode("vertical");
    expect(appliedOpts.at(-1)).toEqual({ crosshair: {
      horzLine: { visible: false, labelVisible: false }, vertLine: { visible: true, labelVisible: true },
    } });
    const afterVertical = appliedOpts.length;
    nav.showCrosshairAt(2000, { price: null, hideHorzWithoutPrice: true });
    listeners.get("pointerenter")!(new Event("pointerenter"));
    crosshairCb!({ point: { x: 10, y: 20 }, logical: 1, time: 2000, paneIndex: 0, sourceEvent: {} });
    expect(appliedOpts).toHaveLength(afterVertical);

    // Dot mode: both lines hidden (the horizontal line is already hidden by vertical mode, so only the vertical line changes).
    nav.setCursorMode("dot");
    expect(appliedOpts.at(-1)).toEqual({ crosshair: { vertLine: { visible: false, labelVisible: false } } });
    const afterDot = appliedOpts.length;
    nav.showCrosshairAt(2000, { price: 107.5, hideHorzWithoutPrice: true });
    listeners.get("pointerenter")!(new Event("pointerenter"));
    expect(appliedOpts).toHaveLength(afterDot);

    // Arrow mode is the same hidden-line state and adds no patch; crosshair mode brings both lines and labels back.
    nav.setCursorMode("arrow");
    expect(appliedOpts).toHaveLength(afterDot);
    crosshairCb!({ point: { x: 10, y: 20 }, logical: 1, time: 2000, paneIndex: 0, sourceEvent: {} });
    expect(appliedOpts).toHaveLength(afterDot);
    nav.setCursorMode("crosshair");
    expect(appliedOpts.at(-1)).toEqual({ crosshair: {
      horzLine: { visible: true, labelVisible: true }, vertLine: { visible: true, labelVisible: true },
    } });
    nav.dispose();
  });

  it("ChartView.setCursorMode hides the OS pointer, moves the nav mode and shows the dot only in Dot mode when idle", () => {
    const attrs = new Map<string, string>();
    const dotStyle = { display: "", transform: "" };
    const navModes: string[] = [];
    const view = Object.assign(Object.create(ChartView.prototype) as ChartView, {
      cursorMode: "crosshair",
      dotSuppressed: false,
      pointerPosition: { x: 40, y: 50 },
      cursorDot: { style: dotStyle } as unknown as HTMLElement,
      element: {
        setAttribute: (name: string, value: string) => attrs.set(name, value),
        removeAttribute: (name: string) => attrs.delete(name),
      } as unknown as HTMLElement,
      nav: { setCursorMode: (mode: string) => navModes.push(mode) },
    });

    view.setCursorMode("crosshair");
    expect(attrs.get("data-cursor-mode")).toBe("crosshair");
    expect(dotStyle.display).toBe("none");
    expect(navModes).toEqual(["crosshair"]);

    view.setCursorMode("dot");
    expect(attrs.get("data-cursor-mode")).toBe("dot");
    expect(dotStyle.display).toBe("block");
    expect(dotStyle.transform).toBe("translate3d(40px, 50px, 0)");

    // A drawing tool/eraser/pointing gesture suppresses the dot; leaving that state restores it.
    view.setPointerDotSuppressed(true);
    expect(dotStyle.display).toBe("none");
    view.setPointerDotSuppressed(false);
    expect(dotStyle.display).toBe("block");

    // Arrow mode leaves the OS pointer alone (no data attribute) and hides the dot.
    view.setCursorMode("arrow");
    expect(attrs.has("data-cursor-mode")).toBe(false);
    expect(dotStyle.display).toBe("none");
    // Horizontal and vertical modes still hide the OS pointer.
    view.setCursorMode("horizontal");
    expect(attrs.get("data-cursor-mode")).toBe("horizontal");
    expect(dotStyle.display).toBe("none");
    view.setCursorMode("vertical");
    expect(attrs.get("data-cursor-mode")).toBe("vertical");
    expect(dotStyle.display).toBe("none");
    expect(navModes).toEqual(["crosshair", "dot", "arrow", "horizontal", "vertical"]);
  });

  it("ChartView draws the solid centre cross only in Crosshair mode at the snapped intersection, suppressed with the dot", () => {
    const crossStyle = { display: "", transform: "", color: "", filter: "" };
    const view = Object.assign(Object.create(ChartView.prototype) as ChartView, {
      cursorMode: "crosshair",
      dotSuppressed: false,
      crossPoint: null,
      cursorCross: { style: crossStyle } as unknown as HTMLElement,
      element: {
        setAttribute: () => undefined,
        removeAttribute: () => undefined,
        getBoundingClientRect: () => ({ left: 100, top: 20 }),
      } as unknown as HTMLElement,
      nav: { setCursorMode: () => undefined },
      chart: {
        priceScale: () => ({ width: () => 0 }),
        panes: () => [{ getHTMLElement: () => ({ getBoundingClientRect: () => ({ left: 100, top: 50 }) }) }],
      },
    });
    const centre = (ChartView.prototype as unknown as { onCrosshairCentre(at: unknown): void }).onCrosshairCentre;

    // No crosshair yet: hidden. A pointer crosshair at plot (10, 20) in pane 0 lands at element (10, 50).
    view.setCursorMode("crosshair");
    expect(crossStyle.display).toBe("none");
    centre.call(view, { index: 1, time: 2000, x: 10, y: 20, paneIndex: 0, fromPointer: true });
    expect(crossStyle.display).toBe("block");
    expect(crossStyle.transform).toBe("translate3d(10px, 50px, 0)");

    // Suppressed while a drawing tool owns the pointer, restored after; other modes never show it.
    view.setPointerDotSuppressed(true);
    expect(crossStyle.display).toBe("none");
    view.setPointerDotSuppressed(false);
    expect(crossStyle.display).toBe("block");
    view.setCursorMode("horizontal");
    expect(crossStyle.display).toBe("none");
    view.setCursorMode("crosshair");
    expect(crossStyle.display).toBe("block");

    // A synced (non-pointer) crosshair and leaving the panes hide it again.
    centre.call(view, { index: null, time: 2000, x: 10, y: 20, paneIndex: 0, fromPointer: false });
    expect(crossStyle.display).toBe("none");
    centre.call(view, { index: 1, time: 2000, x: 30, y: 40, paneIndex: 0, fromPointer: true });
    expect(crossStyle.display).toBe("block");
    centre.call(view, null);
    expect(crossStyle.display).toBe("none");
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
  extendFuture(coveredFirst?: number, coveredLast?: number): void;
  setSeriesWindow(first: number, last: number): void;
  setBars(bars: ReturnType<typeof windowBars>, box: number | null): void;
  wantedAxis(fromRow: number, toRow: number, first: number, last: number): { origin: number; end: number };
  layoutAxis(fromRow: number, toRow: number, first: number, last: number, defer?: boolean): void;
  flushDeferredNow(): void;
  flushWindowListeners(): void;
  dispose(): void;
  reanchor(fromRow: number, toRow: number): void;
  placeWindowRows(fromRow: number, toRow: number, following: boolean, defer?: boolean): void;
  placeWindow(from: number, to: number, following: boolean, defer?: boolean): void;
  placeWindowFromView(): void;
  resetView(interactive?: boolean): void;
  followersCover(fromRow: number, toRow: number): boolean;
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
  /** Whether the followers really write every row of their window (a plain plot, like the bundled Volume); false models a
      script that trims or shifts its rows (show_last / offset). */
  followersWrite?: boolean;
} = {}) {
  const bars = options.bars ?? windowBars(options.count ?? 1000);
  const applied = options.applied ?? bars.time.length;
  const followersWrite = options.followersWrite !== false;
  const state = {
    range: { ...(options.range ?? { from: 450, to: 550 }) },
    following: options.following ?? false,
    shifts: [] as number[],
  };
  const mainData: { time: number }[][] = [];
  const updates: [{ time: number }, boolean][] = [];
  const whitespaceData: { time: number }[][] = [];
  const appliedOptions: Record<string, unknown>[] = [];
  // "Next frame" tasks: a deferred follower write is queued here and only runs when the test says the frame came.
  const frameTasks = new Set<() => void>();
  const model = {
    bars,
    applied,
    originRow: options.originRow ?? 0,
    axisEnd: options.axisEnd ?? applied,
    firstRow: options.firstRow ?? 400,
    lastRow: options.lastRow ?? 600,
    reanchoring: false,
    deferredFlush: false,
    followerFirstRow: options.firstRow ?? 400,
    followerLastRow: options.lastRow ?? 600,
    frameTasks,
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
    // One follower that writes every row of its window (the bundled Volume indicator); a test that counts follower writes
    // adds its own listener on top. Tests of a chart without followers clear the set.
    windowListeners: new Set<() => void>([() => undefined]),
    schedule: (task: () => void) => { frameTasks.add(task); },
    element: {} as HTMLElement,
    alertDrag: { dispose: () => undefined },
    paneLayout: { dispose: () => undefined },
    priceScale: { dispose: () => undefined },
    chart: {
      timeScale: () => ({
        getVisibleLogicalRange: () => state.range,
        setVisibleLogicalRange: (next: { from: number; to: number }) => { state.range = next; },
        unsubscribeVisibleLogicalRangeChange: () => undefined,
        // The engine's time scale at the moment it is asked (after the main write, before the whitespace write): the main
        // series' window rows, the followers' last-written rows (when the harness models a follower that writes every
        // window row), the rows the whitespace still carries and the future slots. Used by the verified whitespace skip.
        timeToIndex: (time: number) => {
          const row = bars.time.indexOf(time);
          if (row >= 0) {
            const mainRow = row >= model.firstRow && row < model.lastRow;
            const followerRow = followersWrite && row >= model.followerFirstRow && row < model.followerLastRow;
            return mainRow || followerRow || model.whitespaceTimes.includes(time) ? row : null;
          }
          const last = bars.time[bars.time.length - 1];
          return last !== undefined && time > last ? 0 : null;
        },
      }),
      remove: () => undefined,
    },
    nav: {
      isFollowing: () => state.following,
      shift: (count: number) => {
        state.shifts.push(count);
        state.range = { from: state.range.from + count, to: state.range.to + count };
      },
      dispose: () => undefined,
      resetPendingWheel: () => undefined,
      keptWindow: () => null as { following: boolean; right: number; width: number; from: number | null; slotOffset: number | null; anchorTime: number | null } | null,
      beginPlacing: () => null,
      restoredFrom: () => null as number | null,
      restoreWindow: () => undefined,
      finishPlacing: () => undefined,
      anchorToLatest: () => undefined,
      resetView: () => { state.range = { from: 0, to: 200 }; },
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
    setBars: WINDOW_PROTO.setBars,
    wantedAxis: WINDOW_PROTO.wantedAxis,
    layoutAxis: WINDOW_PROTO.layoutAxis,
    flushDeferredNow: WINDOW_PROTO.flushDeferredNow,
    flushWindowListeners: WINDOW_PROTO.flushWindowListeners,
    flushDeferred: () => { WINDOW_PROTO.flushDeferredNow.call(model as unknown as ChartView); },
    dispose: WINDOW_PROTO.dispose,
    reanchor: WINDOW_PROTO.reanchor,
    placeWindowRows: WINDOW_PROTO.placeWindowRows,
    placeWindow: WINDOW_PROTO.placeWindow,
    placeWindowFromView: WINDOW_PROTO.placeWindowFromView,
    resetView: WINDOW_PROTO.resetView,
    followersCover: WINDOW_PROTO.followersCover,
    axisNeedsRefresh: WINDOW_PROTO.axisNeedsRefresh,
    onAxis: WINDOW_PROTO.onAxis,
    clampToAxis: WINDOW_PROTO.clampToAxis,
    projectionEnd: WINDOW_PROTO.projectionEnd,
    toLogical: WINDOW_PROTO.toLogical,
    toRow: WINDOW_PROTO.toRow,
    barsShifted: WINDOW_PROTO.barsShifted,
    flushBars: WINDOW_PROTO.flushBars,
    originChanged: WINDOW_PROTO.originChanged,
    // The window-follow task (a class field in the real view): places the window and its axis around the range the
    // re-anchor wrote, deferring its follower write like the real task does.
    moveWindow: () => {
      const range = state.range;
      if (range) WINDOW_PROTO.placeWindow.call(model as unknown as ChartView, range.from, range.to, state.following, true);
    },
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
    const { model, state, mainData, runFrame, frameTasks } = windowHarness({
      bars, firstRow: 0, lastRow: 180, applied: 180, range: { from: -40, to: 210 }, following: true,
    });
    prependRows(bars, 500);
    model.barsShifted(500, 0, 0);
    // The rows move with the page (the view keeps its global rows); the view now reaches past the shifted axis, so the
    // axis and window are rebuilt around it by the window-follow task in the next frame — the window widens to the rows
    // the view shows (three spans, clamped to the rows there are) and is written once there. The bars stay in their slot.
    expect(state.shifts).toEqual([]);
    expect(model.applied).toBe(680);
    expect(frameTasks.size).toBe(1);
    runFrame();
    expect(model.firstRow).toBe(210);
    expect(model.lastRow).toBe(680);
    expect(model.originRow).toBe(210);
    expect(model.axisEnd).toBe(680);
    expect(model.originRow + state.range.from).toBe(460);
    expect(model.originRow + state.range.to).toBe(710);
    expect(mainData).toHaveLength(1);
    expect(mainData[0].map(point => point.time)).toEqual(bars.time.slice(210, 680));
  });

  it("hands a shift that left the axis to the window-follow task instead of writing the shifted stale window first", () => {
    // A backfill page arrives while the view sits at the wall (some blank slots left of the first loaded bar, left of the
    // axis): after the shift the view is left of the shifted axis, so the axis and window have to be rebuilt. The rebuild
    // is the window-follow task's, in the next frame, reading the range the re-anchor wrote: no whitespace is written for
    // the shifted stale window first (round 18: that transient write made a backfill frame exceed T4 in-app).
    const bars = windowBars(3_000);
    const { model, state, mainData, whitespaceData, frameTasks, runFrame } = windowHarness({
      bars, firstRow: 0, lastRow: 2_000, applied: 3_000, originRow: 0, axisEnd: 2_000,
      range: { from: -200, to: 800 }, following: false,
    });
    let writes = 0;
    model.windowListeners.add(() => { writes += 1; });
    prependRows(bars, 5_000);
    model.barsShifted(5_000, 0, 0);
    // The shift moved the rows, the window, the axis and the view by the page: nothing is written yet, and the only queued
    // task is the window-follow placement.
    expect(model.applied).toBe(8_000);
    expect(model.originRow).toBe(5_000);
    expect(model.axisEnd).toBe(7_000);
    expect(model.firstRow).toBe(5_000);
    expect(model.lastRow).toBe(7_000);
    expect(mainData).toEqual([]);
    expect(whitespaceData).toEqual([]);
    expect(frameTasks.size).toBe(1);
    expect(model.originRow + state.range.from).toBe(4_800);
    expect(model.originRow + state.range.to).toBe(5_800);
    runFrame();
    // The view's left rows [4800, 5000) are older rows outside the followers' shifted rows [5000, 7000): the follow frame
    // stays synchronous, placing the window and its axis around the view and writing main and followers together.
    expect(model.firstRow).toBe(3_801);
    expect(model.lastRow).toBe(6_801);
    expect(model.originRow).toBe(3_801);
    expect(model.axisEnd).toBe(6_801);
    expect(mainData).toHaveLength(1);
    expect(mainData[0].map(point => point.time)).toEqual(bars.time.slice(3_801, 6_801));
    expect(writes).toBe(1);
    expect(whitespaceData).toEqual([]);
    expect(model.deferredFlush).toBe(false);
    expect(frameTasks.size).toBe(0);
    expect(model.originRow + state.range.from).toBe(4_800);
    expect(model.originRow + state.range.to).toBe(5_800);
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

describe("union axis deferral (round 18, T4 lever ③′)", () => {
  /** A chart at rest around a 200-row view: window and axis equal [4801, 5401), range 199..399. */
  function deferHarness(count = 10_000) {
    const bars = windowBars(count);
    const view = { from: 5_000, to: 5_200 };
    const win = seriesWindow(view.from, view.to, count, false);
    expect(win).toEqual({ first: 4_801, last: 5_401 });
    const h = windowHarness({
      bars, count, firstRow: win.first, lastRow: win.last, applied: count,
      originRow: win.first, axisEnd: win.last,
      range: { from: view.from - win.first, to: view.to - win.first }, following: false,
    });
    return { ...h, bars, view, win };
  }

  /** R2: every time written to a series is a row of the frame's axis `[origin, end)` or a future slot past the last bar. */
  function onAxisTimes(points: { time: number }[], bars: ReturnType<typeof windowBars>, origin: number, end: number): boolean {
    const rows = new Set(bars.time.slice(origin, end));
    const last = bars.time[bars.time.length - 1];
    return points.every(point => rows.has(point.time)
      || (point.time > last && point.time <= last + FUTURE_AHEAD * WINDOW_STEP && (point.time - last) % WINDOW_STEP === 0));
  }

  type Harness = ReturnType<typeof deferHarness>;

  /** Move the visible range to rows `[fromRow, toRow)` and run the window-follow placement (the deferrable one). */
  function pan({ model, state }: Harness, fromRow: number, toRow: number): void {
    state.range = { from: fromRow - model.originRow, to: toRow - model.originRow };
    model.placeWindow(state.range.from, state.range.to, false, true);
  }

  const fixes = (model: { originRow: number; axisEnd: number; firstRow: number; lastRow: number }) => ({
    origin: model.originRow, axisEnd: model.axisEnd, first: model.firstRow, last: model.lastRow,
  });

  it("defers the follower write for a contiguous pan: frame 1 writes main only (the followers' old rows carry the union), frame 2 writes the followers and shrinks the axis", () => {
    const h = deferHarness();
    const { model, state, mainData, whitespaceData, bars, runFrame, frameTasks } = h;
    const writes: { origin: number; axisEnd: number; first: number; last: number }[] = [];
    model.windowListeners.add(() => writes.push(fixes(model)));
    // Pan 120 rows right: the window moves [4801, 5401) → [4921, 5521); the union axis is [4801, 5521) (720 rows ≤ 5 spans).
    pan(h, 5_120, 5_320);
    // Frame N: the main series takes the new window, the axis carries the union, the followers are not written yet.
    expect(model.originRow).toBe(4_801);
    expect(model.axisEnd).toBe(5_521);
    expect(model.firstRow).toBe(4_921);
    expect(model.lastRow).toBe(5_521);
    expect(writes).toEqual([]);
    expect(frameTasks.size).toBe(1);
    expect(mainData).toHaveLength(1);
    expect(mainData[0][0].time).toBe(bars.time[4_921]);
    expect(mainData[0].at(-1)!.time).toBe(bars.time[5_520]);
    // R2 on frame N: every time written is a row of the union axis (or a future slot); the union is carried without a
    // whitespace write: main holds the new window [4921, 5521) and the followers still hold the old window [4801, 5401),
    // which carries the 120 rows [4801, 4921) the new window dropped at the head.
    expect(onAxisTimes(mainData[0], bars, 4_801, 5_521)).toBe(true);
    expect(whitespaceData).toEqual([]);
    // The same global rows stay on screen, re-anchored against the union origin.
    expect(model.originRow + state.range.from).toBe(5_120);
    expect(model.originRow + state.range.to).toBe(5_320);
    // Frame N+1: the followers write the current window on the wanted axis; the axis shrinks; the rows stay where they were.
    runFrame();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toEqual({ origin: 4_921, axisEnd: 5_521, first: 4_921, last: 5_521 });
    expect(fixes(model)).toEqual({ origin: 4_921, axisEnd: 5_521, first: 4_921, last: 5_521 });
    expect(model.originRow + state.range.from).toBe(5_120);
    expect(model.originRow + state.range.to).toBe(5_320);
    expect(frameTasks.size).toBe(0);
    // R2 on frame N+1: the rows the followers wrote are the shrunken axis' rows; the whitespace never needed a write, since
    // its points (the future slots) were the same before, during and after the move.
    expect(writes[0].first).toBeGreaterThanOrEqual(writes[0].origin);
    expect(writes[0].last).toBeLessThanOrEqual(writes[0].axisEnd);
    expect(whitespaceData).toEqual([]);
  });

  it("writes to the whitespace only the union rows neither the new window nor the followers hold", () => {
    const h = deferHarness();
    const { model, state, mainData, whitespaceData, bars, runFrame } = h;
    // The followers were last written for tighter rows [5000, 5401) than the old window [4801, 5401): the viewport
    // [5120, 5320] is covered (floor 5120 >= 5000, ceil 5320 < 5401), so the move still defers — but the union rows
    // [4801, 4921) outside both the new window and the followers have to go to the whitespace, or the axis would lose them.
    model.followerFirstRow = 5_000;
    model.followerLastRow = 5_401;
    pan(h, 5_120, 5_320);
    expect(model.deferredFlush).toBe(true);
    expect(fixes(model)).toEqual({ origin: 4_801, axisEnd: 5_521, first: 4_921, last: 5_521 });
    const frameN = whitespaceData.at(-1)!;
    expect(frameN.length).toBe(120 + FUTURE_AHEAD);
    expect(frameN.slice(0, 120).map(point => point.time)).toEqual(bars.time.slice(4_801, 4_921));
    expect(onAxisTimes(frameN, bars, 4_801, 5_521)).toBe(true);
    // The union [4801, 5521) has no gap on frame N: new main window, the followers' rows and the whitespace together.
    const rows = new Set<number>();
    for (const point of mainData[0]) rows.add(bars.time.indexOf(point.time));
    for (let row = model.followerFirstRow; row < model.followerLastRow; row++) rows.add(row);
    for (const point of frameN) { const row = bars.time.indexOf(point.time); if (row >= 0) rows.add(row); }
    for (let row = 4_801; row < 5_521; row++) expect(rows.has(row)).toBe(true);
    // Frame N+1: the followers take the wanted window; the rows [4801, 4921) are no longer on the axis, so the whitespace
    // goes back to the future slots alone.
    runFrame();
    expect(fixes(model)).toEqual({ origin: 4_921, axisEnd: 5_521, first: 4_921, last: 5_521 });
    expect(whitespaceData.at(-1)!.length).toBe(FUTURE_AHEAD);
    expect(whitespaceData.at(-1)!.every(point => point.time > bars.time[bars.time.length - 1])).toBe(true);
    expect(model.originRow + state.range.from).toBe(5_120);
    expect(model.originRow + state.range.to).toBe(5_320);
  });

  it("coalesces two window moves before the flush into one follower write and one shrink", () => {
    const h = deferHarness();
    const { model, state, mainData, runFrame, frameTasks } = h;
    let writes = 0;
    model.windowListeners.add(() => { writes += 1; });
    // Both moves keep the viewport inside the rows the followers were last written for ([4801, 5401)): only then may a
    // move defer (a viewport reaching past them is the synchronous fallback, tested below).
    pan(h, 5_060, 5_260);
    expect(model.deferredFlush).toBe(true);
    // A second move before the flush: the union expands to [4801, 5521) (the second wanted axis is [4921, 5521)).
    pan(h, 5_120, 5_320);
    expect(frameTasks.size).toBe(1);
    expect(writes).toBe(0);
    expect(mainData).toHaveLength(2);
    expect(fixes(model)).toEqual({ origin: 4_801, axisEnd: 5_521, first: 4_921, last: 5_521 });
    runFrame();
    expect(writes).toBe(1);
    expect(fixes(model)).toEqual({ origin: 4_921, axisEnd: 5_521, first: 4_921, last: 5_521 });
    expect(model.originRow + state.range.from).toBe(5_120);
    expect(model.originRow + state.range.to).toBe(5_320);
  });

  it("keeps a move whose union axis exceeds the cap synchronous even when the viewport is covered", () => {
    const h = deferHarness();
    const { model, state, mainData, frameTasks, bars } = h;
    let writes = 0;
    model.windowListeners.add(() => { writes += 1; });
    // The cap is T2's five visible spans. A zoom-in to a 100-row visible span keeps the viewport [4900, 5000] inside the
    // followers' window [4801, 5401) (so coverage passes) but its union [4801, 5401) is 600 rows > 5 × 100 = 500.
    expect(UNION_AXIS_SPANS).toBe(5);
    expect(unionAxisWithinCap(4_801, 5_401, 4_900, 5_000)).toBe(false);
    expect(model.followersCover(4_900, 5_000)).toBe(true);
    pan(h, 4_900, 5_000);
    expect(writes).toBe(1);
    expect(frameTasks.size).toBe(0);
    expect(model.deferredFlush).toBe(false);
    expect(fixes(model)).toEqual({ origin: 4_801, axisEnd: 5_101, first: 4_801, last: 5_101 });
    expect(mainData).toHaveLength(1);
    expect(model.originRow + state.range.from).toBe(4_900);
    expect(model.originRow + state.range.to).toBe(5_000);
    // R2 stays: the main series was written for the new window, and the whitespace needs no write (the window is the
    // whole axis at slack 1, so its points are the same future slots as before).
    expect(onAxisTimes(mainData[0], bars, 4_801, 5_101)).toBe(true);
    expect(h.whitespaceData).toEqual([]);
    // A disjoint jump (go to / reset view path through the same follow placement) is far past the cap: synchronous too.
    pan(h, 8_500, 8_700);
    expect(writes).toBe(2);
    expect(frameTasks.size).toBe(0);
    expect(model.deferredFlush).toBe(false);
    expect(fixes(model)).toEqual({ origin: 8_301, axisEnd: 8_901, first: 8_301, last: 8_901 });
    expect(model.originRow + state.range.from).toBe(8_500);
    expect(onAxisTimes(mainData.at(-1)!, bars, 8_301, 8_901)).toBe(true);
  });

  it("keeps a move whose viewport reaches past the rows the followers hold synchronous, and defers again once they cover it", () => {
    const h = deferHarness();
    const { model, state, frameTasks, runFrame } = h;
    let writes = 0;
    model.windowListeners.add(() => { writes += 1; });
    // 1.5 visible spans right: the union (900 rows) is inside the 5-span cap, but the viewport's new right rows
    // [5401, 5500] are outside the window the followers were last written for ([4801, 5401)) — a deferred frame would show
    // truncated indicator/comparison lines there. Synchronous instead: the followers are written in the same task.
    expect(unionAxisWithinCap(4_801, 5_701, 5_300, 5_500)).toBe(true);
    expect(model.followersCover(5_300, 5_500)).toBe(false);
    pan(h, 5_300, 5_500);
    expect(writes).toBe(1);
    expect(frameTasks.size).toBe(0);
    expect(model.deferredFlush).toBe(false);
    expect(fixes(model)).toEqual({ origin: 5_101, axisEnd: 5_701, first: 5_101, last: 5_701 });
    expect(model.originRow + state.range.from).toBe(5_300);
    expect(model.originRow + state.range.to).toBe(5_500);
    // The synchronous write moved the followers to [5101, 5701): a small pan whose viewport they cover defers again.
    expect(model.followersCover(5_360, 5_560)).toBe(true);
    pan(h, 5_360, 5_560);
    expect(writes).toBe(1);
    expect(frameTasks.size).toBe(1);
    expect(model.deferredFlush).toBe(true);
    runFrame();
    expect(writes).toBe(2);
    expect(model.originRow + state.range.from).toBe(5_360);
    expect(model.originRow + state.range.to).toBe(5_560);
  });

  it("does not defer a fractional viewport whose partially drawn edge row lies outside the followers' rows (coverage edge)", () => {
    const h = deferHarness();
    const { model, state, frameTasks } = h;
    let writes = 0;
    model.windowListeners.add(() => { writes += 1; });
    // View [5200.3, 5400.3]: the centre-visible rows are 5200..5400 (inside the followers' [4801, 5401)), but the engine's
    // strict range (floor(from) .. ceil(to)) reaches row 5401, which can still be drawn at the right edge: no deferral.
    expect(unionAxisWithinCap(4_801, 5_602, 5_200.3, 5_400.3)).toBe(true);
    expect(model.followersCover(5_200.3, 5_400.3)).toBe(false);
    state.range = { from: 5_200.3 - model.originRow, to: 5_400.3 - model.originRow };
    model.placeWindow(state.range.from, state.range.to, false, true);
    expect(writes).toBe(1);
    expect(model.deferredFlush).toBe(false);
    expect(frameTasks.size).toBe(0);
    expect(model.originRow + state.range.from).toBeCloseTo(5_200.3, 6);
    expect(model.originRow + state.range.to).toBeCloseTo(5_400.3, 6);
  });
  it("falls back synchronously when a second move in the same frame leaves the union or the coverage", () => {
    const h = deferHarness();
    const { model, state, runFrame, frameTasks, mainData } = h;
    let writes = 0;
    model.windowListeners.add(() => { writes += 1; });
    pan(h, 5_060, 5_260);
    expect(model.deferredFlush).toBe(true);
    expect(frameTasks.size).toBe(1);
    // The second move in the same frame jumps far past the followers' rows (and the cap): the pending task is cancelled
    // and the followers are written synchronously for the new window.
    pan(h, 8_500, 8_700);
    expect(model.deferredFlush).toBe(false);
    expect(frameTasks.size).toBe(0);
    expect(writes).toBe(1);
    expect(fixes(model)).toEqual({ origin: 8_301, axisEnd: 8_901, first: 8_301, last: 8_901 });
    expect(mainData).toHaveLength(2);
    expect(model.originRow + state.range.from).toBe(8_500);
    runFrame();
    expect(writes).toBe(1);
  });

  it("shrinks the axis tail on a leftward pan and clamps a follower projection past the window to the shrunken axis (R2)", () => {
    const h = deferHarness();
    const { model, bars, runFrame } = h;
    const written: number[] = [];
    // A follower that projects 20 rows past the window when the axis lets it (a Pine positive offset / fill, onAxis-guarded
    // like the real indicator view): it must be clamped to the axis the frame ends up carrying, not the union.
    model.windowListeners.add(() => {
      for (let row = model.firstRow; row < model.lastRow + 20; row++) if (model.onAxis(row)) written.push(row);
    });
    // 120 rows left: window [4801, 5401) → [4681, 5281); the union keeps the old tail, [4681, 5401).
    pan(h, 4_880, 5_080);
    expect(fixes(model)).toEqual({ origin: 4_681, axisEnd: 5_401, first: 4_681, last: 5_281 });
    // The union [4681, 5401) is covered without a whitespace write: the new main window holds [4681, 5281) and the
    // followers still hold the old window [4801, 5401), which carries the 120 old tail rows [5281, 5401).
    expect(h.whitespaceData).toEqual([]);
    runFrame();
    // The tail shrank back to the window: [4681, 5281), and the projection rows past the window were clamped to it.
    expect(fixes(model)).toEqual({ origin: 4_681, axisEnd: 5_281, first: 4_681, last: 5_281 });
    expect(written.at(-1)).toBe(5_280);
    expect(written.every(row => row >= model.originRow && row < model.axisEnd)).toBe(true);
    expect(h.whitespaceData).toEqual([]);
    expect(model.originRow + h.state.range.from).toBe(4_880);
    expect(model.originRow + h.state.range.to).toBe(5_080);
  });

  it("writes the followers synchronously in snapshot/export mode, which has no deferral", () => {
    const bars = windowBars(6_000);
    const h = windowHarness({
      bars, firstRow: 2_801, lastRow: 3_401, applied: 6_000, originRow: 0, axisEnd: 6_000,
      range: { from: 3_000, to: 3_200 }, snapshot: true,
    });
    let writes = 0;
    h.model.windowListeners.add(() => { writes += 1; });
    h.model.placeWindow(3_120, 3_320, false, true);
    expect(writes).toBe(1);
    expect(h.frameTasks.size).toBe(0);
    expect(h.model.deferredFlush).toBe(false);
    // Snapshot keeps every row on the axis (origin 0, axis = applied), never a union.
    expect(h.model.originRow).toBe(0);
    expect(h.model.axisEnd).toBe(6_000);
  });

  it("resolves a pending deferral synchronously when a synchronous placement (reset/jump) runs", () => {
    const h = deferHarness();
    const { model, state, runFrame, frameTasks } = h;
    let writes = 0;
    model.windowListeners.add(() => { writes += 1; });
    pan(h, 5_120, 5_320);
    expect(model.deferredFlush).toBe(true);
    expect(frameTasks.size).toBe(1);
    // placeWindowFromView is the synchronous placement (reset view, anchorToLatest, ...): followers written now, the
    // pending flush task cancelled.
    model.placeWindowFromView();
    expect(writes).toBe(1);
    expect(model.deferredFlush).toBe(false);
    expect(frameTasks.size).toBe(0);
    expect(fixes(model)).toEqual({ origin: 4_921, axisEnd: 5_521, first: 4_921, last: 5_521 });
    runFrame();
    expect(writes).toBe(1);
    expect(model.originRow + state.range.from).toBe(5_120);
    // resetView (a programmatic jump through nav) resolves a pending deferral the same way: its placement is synchronous.
    pan(h, 5_060, 5_260);
    expect(model.deferredFlush).toBe(true);
    expect(frameTasks.size).toBe(1);
    model.resetView(false);
    expect(model.deferredFlush).toBe(false);
    expect(frameTasks.size).toBe(0);
    expect(writes).toBe(2);
    // nav.resetView put the view on rows 4861..5061 (range 0..200 against the union origin 4861); the window and axis are
    // the wanted ones for that view ([4662, 5262)), not a union.
    expect(fixes(model)).toEqual({ origin: 4_662, axisEnd: 5_262, first: 4_662, last: 5_262 });
    expect(model.originRow + state.range.from).toBe(4_861);
    expect(model.originRow + state.range.to).toBe(5_061);
    runFrame();
    expect(writes).toBe(2);
  });

  it("cancels the pending flush on dispose()", () => {
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    const h = deferHarness();
    const { model, frameTasks, runFrame } = h;
    let writes = 0;
    model.windowListeners.add(() => { writes += 1; });
    pan(h, 5_120, 5_320);
    expect(frameTasks.size).toBe(1);
    WINDOW_PROTO.dispose.call(model as unknown as ChartView);
    expect(frameTasks.size).toBe(0);
    expect(model.deferredFlush).toBe(false);
    runFrame();
    expect(writes).toBe(0);
  });

  it("keeps a pending deferral across a pure shift and flushes the followers synchronously when rows are dropped", () => {
    // Pure shift: prepend 100 rows with no drop; the union axis, window and view rows all move by 100, the deferral stays.
    const pure = deferHarness();
    const pureWrites: { origin: number; axisEnd: number; first: number; last: number }[] = [];
    pure.model.windowListeners.add(() => pureWrites.push(fixes(pure.model)));
    pan(pure, 5_120, 5_320);
    prependRows(pure.bars, 100);
    pure.model.barsShifted(100, 0, 0);
    expect(pure.model.deferredFlush).toBe(true);
    expect(pureWrites).toEqual([]);
    expect(pure.frameTasks.size).toBe(1);
    expect(fixes(pure.model)).toEqual({ origin: 4_901, axisEnd: 5_621, first: 5_021, last: 5_621 });
    expect(pure.model.originRow + pure.state.range.from).toBe(5_220);
    pure.runFrame();
    expect(pureWrites).toHaveLength(1);
    expect(pureWrites[0].first).toBeGreaterThanOrEqual(pureWrites[0].origin);
    expect(pureWrites[0].last).toBeLessThanOrEqual(pureWrites[0].axisEnd);
    expect(fixes(pure.model)).toEqual({ origin: 5_021, axisEnd: 5_621, first: 5_021, last: 5_621 });
    expect(pure.model.originRow + pure.state.range.from).toBe(5_220);
    expect(pure.model.originRow + pure.state.range.to).toBe(5_420);

    // Drop with a shift: the newest 100 rows are evicted; the followers are written synchronously inside barsShifted for
    // the shifted window (no row is left outside the shifted axis), and the pending task is cancelled.
    const dropped = deferHarness();
    const dropWrites: { origin: number; axisEnd: number; first: number; last: number }[] = [];
    dropped.model.windowListeners.add(() => dropWrites.push(fixes(dropped.model)));
    pan(dropped, 5_120, 5_320);
    expect(dropped.model.deferredFlush).toBe(true);
    for (const column of [dropped.bars.time, dropped.bars.closeTime, dropped.bars.open, dropped.bars.high, dropped.bars.low, dropped.bars.close, dropped.bars.volume]) {
      column.splice(column.length - 100, 100);
    }
    dropped.model.barsShifted(0, 0, 100);
    expect(dropWrites).toHaveLength(1);
    expect(dropped.model.deferredFlush).toBe(false);
    expect(dropped.frameTasks.size).toBe(0);
    expect(dropWrites[0].first).toBeGreaterThanOrEqual(dropWrites[0].origin);
    expect(dropWrites[0].last).toBeLessThanOrEqual(dropWrites[0].axisEnd);
    expect(dropWrites[0]).toEqual({ origin: 4_801, axisEnd: 5_521, first: 4_921, last: 5_521 });
    dropped.runFrame();
    expect(dropWrites).toHaveLength(1);
  });

  it("resolves a pending deferral synchronously when a shift that leaves the window due for a move lands before the flush", () => {
    const h = deferHarness();
    const { model, state, mainData, whitespaceData, frameTasks, runFrame } = h;
    const writes: { origin: number; axisEnd: number; first: number; last: number }[] = [];
    model.windowListeners.add(() => writes.push(fixes(model)));
    pan(h, 5_120, 5_320);
    expect(model.deferredFlush).toBe(true);
    expect(frameTasks.size).toBe(1);
    // The view goes near the window's right edge (within half a slack): the next window move has to move the window.
    state.range = { from: 5_000 - model.originRow, to: 5_200 - model.originRow };
    // A backfill page arrives before the flush. The shift moves the view, the window, the axis and the followers by the
    // page, and the shifted window is due for a move: the pending deferral is resolved right here, synchronously, for
    // the shifted window (the followers are written for it once and the pending task cancelled). The window move itself
    // is the next range change's follow task, as for any shift that leaves the window due (round 18 keeps this path
    // synchronous: a shift that resolves a deferral keeps its work out of the follow frame).
    prependRows(h.bars, 100);
    model.barsShifted(100, 0, 0);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toEqual({ origin: 5_021, axisEnd: 5_621, first: 5_021, last: 5_621 });
    expect(fixes(model)).toEqual({ origin: 5_021, axisEnd: 5_621, first: 5_021, last: 5_621 });
    expect(mainData).toHaveLength(1);
    // A pure prepend leaves the future slots where they were: the whitespace needs no write at all.
    expect(whitespaceData).toEqual([]);
    expect(model.originRow + state.range.from).toBe(5_100);
    expect(model.originRow + state.range.to).toBe(5_300);
    expect(model.deferredFlush).toBe(false);
    // The shifted window is still due for a move (the view is within half a slack of its edge): the follow task is queued.
    expect(frameTasks.size).toBe(1);
    runFrame();
    expect(model.firstRow).toBe(4_901);
    expect(model.lastRow).toBe(5_501);
    expect(model.deferredFlush).toBe(true);
    expect(mainData).toHaveLength(2);
    runFrame();
    expect(fixes(model)).toEqual({ origin: 4_901, axisEnd: 5_501, first: 4_901, last: 5_501 });
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual({ origin: 4_901, axisEnd: 5_501, first: 4_901, last: 5_501 });
    expect(model.originRow + state.range.from).toBe(5_100);
    expect(model.originRow + state.range.to).toBe(5_300);
  });

  it("writes the followers synchronously on the wanted axis when a dropped shift lands on a pending deferral and leaves the axis", () => {
    const h = deferHarness();
    const { model, state, mainData, whitespaceData, runFrame, frameTasks } = h;
    const writes: { origin: number; axisEnd: number; first: number; last: number }[] = [];
    model.windowListeners.add(() => writes.push(fixes(model)));
    pan(h, 5_120, 5_320);
    expect(model.deferredFlush).toBe(true);
    state.range = { from: 5_000 - model.originRow, to: 5_200 - model.originRow };
    // The page prepends 100 rows and the budget evicts the newest 100: the new last bar moves, so the future slots on the
    // whitespace move too. The axis has to be re-laid (the view is near the window's edge), and the pending deferral's
    // followers are written after the wanted axis is set — not before the re-lay, so a follower projection is clamped to
    // the axis this frame ends up carrying (R2).
    prependRows(h.bars, 100);
    for (const column of [h.bars.time, h.bars.closeTime, h.bars.open, h.bars.high, h.bars.low, h.bars.close, h.bars.volume]) column.splice(column.length - 100, 100);
    model.barsShifted(100, 0, 100);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toEqual({ origin: 5_021, axisEnd: 5_621, first: 5_021, last: 5_621 });
    expect(fixes(model)).toEqual({ origin: 5_021, axisEnd: 5_621, first: 5_021, last: 5_621 });
    expect(model.deferredFlush).toBe(false);
    expect(mainData).toHaveLength(1);
    // The dropped newest rows moved the future slots: the whitespace is rewritten for them (the window is the whole axis).
    expect(whitespaceData.at(-1)!.length).toBe(FUTURE_AHEAD);
    expect(whitespaceData.at(-1)!.every(point => point.time > h.bars.time[h.bars.time.length - 1])).toBe(true);
    expect(frameTasks.size).toBe(1);
  });

  it("does not defer with no follower series: the sync write sets the main series on the wanted axis", () => {
    const h = deferHarness();
    const { model, state, mainData, whitespaceData, runFrame } = h;
    model.windowListeners.clear();
    let writes = 0;
    pan(h, 5_120, 5_320);
    // No indicator and no comparison: nothing would carry the union's old rows, so the move is synchronous (and needs
    // just the one main write — the window is the axis at slack 1, so the whitespace keeps the same future slots).
    expect(model.deferredFlush).toBe(false);
    expect(writes).toBe(0);
    expect(fixes(model)).toEqual({ origin: 4_921, axisEnd: 5_521, first: 4_921, last: 5_521 });
    expect(mainData).toHaveLength(1);
    expect(model.originRow + state.range.from).toBe(5_120);
    expect(model.originRow + state.range.to).toBe(5_320);
    runFrame();
    expect(mainData).toHaveLength(1);
  });

  it("puts union rows on the whitespace when the followers do not carry them (a script trimming or shifting its rows)", () => {
    // The follower is written for the window's rows nominally, but its series does not hold every row (show_last / offset):
    // the verified skip asks the engine's scale after the main write, so the rows no series holds go to the whitespace
    // instead of dropping off the scale for a frame.
    const bars = windowBars(10_000);
    const h = windowHarness({
      bars, count: 10_000, firstRow: 4_801, lastRow: 5_401, applied: 10_000, originRow: 4_801, axisEnd: 5_401,
      range: { from: 5_000 - 4_801, to: 5_200 - 4_801 }, following: false, followersWrite: false,
    });
    const { model, state, mainData, whitespaceData, runFrame } = h;
    let writes = 0;
    model.windowListeners.add(() => { writes += 1; });
    h.state.range = { from: 5_120 - model.originRow, to: 5_320 - model.originRow };
    model.placeWindow(h.state.range.from, h.state.range.to, false, true);
    expect(model.deferredFlush).toBe(true);
    expect(fixes(model)).toEqual({ origin: 4_801, axisEnd: 5_521, first: 4_921, last: 5_521 });
    const frameN = whitespaceData.at(-1)!;
    expect(frameN.length).toBe(120 + FUTURE_AHEAD);
    expect(frameN.slice(0, 120).map(point => point.time)).toEqual(bars.time.slice(4_801, 4_921));
    // Frame N+1: the followers now write the new window (the harness models their rows from then on) and the whitespace
    // shrinks back to the future slots.
    runFrame();
    expect(fixes(model)).toEqual({ origin: 4_921, axisEnd: 5_521, first: 4_921, last: 5_521 });
    expect(whitespaceData.at(-1)!.length).toBe(FUTURE_AHEAD);
    expect(model.originRow + state.range.from).toBe(5_120);
    expect(model.originRow + state.range.to).toBe(5_320);
  });

  it("keeps a shift that drops the newest rows synchronous: the future slots move with them, alone in the event's frame", () => {
    // A page arrives while the budget evicts the newest rows (a pan right at the 100k budget): the newest bar moves back,
    // so the future slots on the whitespace move with it. That rewrite stays in barsShifted itself (the drop branch keeps
    // its synchronous axis rebuild), so the window-follow frame that follows keeps to its single window/follower write.
    const bars = windowBars(3_000);
    const { model, state, mainData, whitespaceData, frameTasks, runFrame } = windowHarness({
      bars, firstRow: 0, lastRow: 2_000, applied: 3_000, originRow: 0, axisEnd: 2_000,
      range: { from: -200, to: 800 }, following: false,
    });
    let writes = 0;
    model.windowListeners.add(() => { writes += 1; });
    prependRows(bars, 5_000);
    for (const column of [bars.time, bars.closeTime, bars.open, bars.high, bars.low, bars.close, bars.volume]) column.splice(column.length - 1_000, 1_000);
    const lastBefore = bars.time[bars.time.length - 1];
    model.barsShifted(5_000, 0, 1_000);
    // The view sits left of the shifted axis: the axis is rebuilt here around the shifted window (its lead reaches rows
    // [4550, 5000) ahead of the window) and the whitespace carries those rows plus the moved future slots.
    expect(model.applied).toBe(7_000);
    expect(model.originRow).toBe(4_550);
    expect(model.axisEnd).toBe(7_000);
    expect(model.firstRow).toBe(5_000);
    expect(model.lastRow).toBe(7_000);
    expect(mainData).toEqual([]);
    expect(whitespaceData).toHaveLength(1);
    expect(whitespaceData[0].slice(0, 450).map(point => point.time)).toEqual(bars.time.slice(4_550, 5_000));
    expect(whitespaceData[0].slice(450).map(point => point.time)).toEqual(Array.from({ length: FUTURE_AHEAD }, (_, k) => lastBefore + (k + 1) * WINDOW_STEP));
    expect(model.originRow + state.range.from).toBe(4_800);
    expect(model.originRow + state.range.to).toBe(5_800);
    // The shifted window is due for a move (the view is left of its head): the follow task places it next frame.
    expect(frameTasks.size).toBe(1);
    runFrame();
    expect(model.firstRow).toBe(3_801);
    expect(model.lastRow).toBe(6_801);
    expect(model.originRow).toBe(3_801);
    expect(model.axisEnd).toBe(6_801);
    expect(mainData).toHaveLength(1);
    expect(writes).toBe(1);
    expect(model.originRow + state.range.from).toBe(4_800);
    expect(model.originRow + state.range.to).toBe(5_800);
  });

  it("resolves a pending deferral when flushBars takes the multi-row replace path (setBars), writing the followers once", () => {
    const h = deferHarness();
    const { model, state, bars, runFrame, frameTasks, mainData } = h;
    let writes = 0;
    model.windowListeners.add(() => { writes += 1; });
    pan(h, 5_120, 5_320);
    expect(model.deferredFlush).toBe(true);
    // The harness applies restoreWindow synchronously (with real Lightweight Charts it is queued until the next draw):
    // the row keep is restored against the origin set by setBars.
    model.nav.restoreWindow = () => { state.range = { from: 5_120 - model.originRow, to: 5_320 - model.originRow }; };
    // Two closed rows arrive at once (a window sent in pieces, or bars missed while the source was away): flushBars
    // goes through setBars, which resolves the deferral and writes the followers itself.
    for (let k = 0; k < 2; k++) {
      const lastTime = bars.time[bars.time.length - 1];
      bars.time.push(lastTime + WINDOW_STEP);
      bars.closeTime.push(lastTime + 2 * WINDOW_STEP);
      for (const column of [bars.open, bars.high, bars.low, bars.close, bars.volume]) column.push(column[column.length - 1]);
    }
    model.flushBars();
    expect(model.deferredFlush).toBe(false);
    expect(frameTasks.size).toBe(0);
    expect(writes).toBe(1);
    expect(model.applied).toBe(10_002);
    // The deferred frame N wrote the main series once ([4921, 5521)), and the replace wrote the same window again: the
    // followers were written exactly once, by the replace.
    expect(mainData).toHaveLength(2);
    expect(mainData.at(-1)!.length).toBe(600);
    expect(mainData.at(-1)![0].time).toBe(bars.time[4_921]);
    expect(fixes(model)).toEqual({ origin: 4_921, axisEnd: 5_521, first: 4_921, last: 5_521 });
    expect(model.originRow + state.range.from).toBe(5_120);
    expect(model.originRow + state.range.to).toBe(5_320);
    runFrame();
    expect(writes).toBe(1);
  });
  it("resolves a pending deferral synchronously on a whole-window replace (setBars), never a union", () => {
    const h = deferHarness();
    const { model, state, bars, runFrame, frameTasks } = h;
    const writes: { origin: number; axisEnd: number; first: number; last: number }[] = [];
    model.windowListeners.add(() => writes.push(fixes(model)));
    pan(h, 5_120, 5_320);
    expect(model.deferredFlush).toBe(true);
    // A slot-anchored keep for the replaced window; the replaced bars are the same object (the feed's window), so the
    // restore target is the row the view sits on.
    model.nav.keptWindow = () => ({ following: false, right: 0, width: 200, from: null, slotOffset: 5_120, anchorTime: bars.time[0] });
    model.nav.restoredFrom = () => 5_120;
    // What the navigation controller does on restore: the kept rows as a logical range against the new origin.
    model.nav.restoreWindow = () => { state.range = { from: 5_120 - model.originRow, to: 5_320 - model.originRow }; };
    model.setBars(bars, null);
    // The replace is synchronous: the followers are written in this task for the new window, the pending flush is gone and
    // the axis is the wanted one ([4921, 5521)), not a union.
    expect(writes).toHaveLength(1);
    expect(writes[0]).toEqual({ origin: 4_921, axisEnd: 5_521, first: 4_921, last: 5_521 });
    expect(model.deferredFlush).toBe(false);
    expect(frameTasks.size).toBe(0);
    expect(fixes(model)).toEqual({ origin: 4_921, axisEnd: 5_521, first: 4_921, last: 5_521 });
    expect(model.originRow + state.range.from).toBe(5_120);
    runFrame();
    expect(writes).toHaveLength(1);
    // A second replace at rest still schedules nothing and writes no follower (no deferral was pending).
    const before = writes.length;
    model.setBars(bars, null);
    expect(frameTasks.size).toBe(0);
    expect(model.deferredFlush).toBe(false);
    expect(writes.length).toBe(before);
  });
});
