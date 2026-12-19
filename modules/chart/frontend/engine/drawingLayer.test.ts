import { describe, expect, it, vi } from "vitest";
import { DrawingLayer } from "./drawingLayer";
import { TimeMap } from "./timeMap";
import type { Bars } from "./bars";
import type { Drawing, GeometryBar } from "../drawings/types";
import type { ChartColors } from "./theme";
import type { IChartApiBase, ISeriesApi, SeriesType } from "lightweight-charts";

const COLORS: ChartColors = {
  background: "#000", text: "#fff", textStrong: "#fff", textMuted: "#888", grid: "#111", font: "sans-serif", fontSize: 12,
  vertGrid: "#111", horzGrid: "#111", crosshair: "#888", crosshairLabel: "#222",
  separator: "#222", accent: "#f90", tooltipFill: "#111", clear: "transparent", handleFill: "#000",
  up: "#0f0", down: "#f00", borderUp: "#0f0", borderDown: "#f00", wickUp: "#0f0", wickDown: "#f00",
  series: ["#f90"],
};

function makeLayer(options: {
  bars?: GeometryBar[];
  priceToCoordinate?: (price: number) => number | null;
  originRow?: number;
} = {}) {
  const geomBars: GeometryBar[] = options.bars ?? [
    { time: 1_000, open: 100, high: 110, low: 90, close: 105, volume: 100 },
    { time: 2_000, open: 105, high: 120, low: 100, close: 115, volume: 200 },
    { time: 3_000, open: 115, high: 125, low: 105, close: 110, volume: 150 },
  ];
  const rawBars: Bars = {
    time: geomBars.map(b => b.time),
    closeTime: geomBars.map(b => b.time + 1_000),
    open: geomBars.map(b => b.open),
    high: geomBars.map(b => b.high),
    low: geomBars.map(b => b.low),
    close: geomBars.map(b => b.close),
    volume: geomBars.map(b => b.volume),
  };
  const timeMap = new TimeMap(rawBars, { kind: "continuous", step: 1_000 });
  const geometryBarsSpy = vi.fn(() => geomBars);
  const layer = new DrawingLayer({
    timeMap: () => timeMap,
    originRow: () => options.originRow ?? 0,
    geometryBars: geometryBarsSpy,
    colors: COLORS,
    formatTime: t => String(t),
    formatPrice: p => p.toFixed(2),
    pointValue: 1,
  });

  const priceToCoord = options.priceToCoordinate ?? ((p: number) => 200 - p);
  const series = {
    priceToCoordinate: priceToCoord,
    coordinateToPrice: (y: number) => 200 - y,
    getPane: () => ({ getHeight: () => 300 }),
  } as unknown as ISeriesApi<SeriesType, number>;
  const chart = {
    timeScale: () => ({
      width: () => 600,
      options: () => ({ barSpacing: 100 }),
      logicalToCoordinate: (logical: number) => 50 + logical * 100,
      coordinateToLogical: (x: number) => (x - 50) / 100,
    }),
  } as unknown as IChartApiBase<number>;

  layer.attached({ chart, series, requestUpdate: vi.fn() } as never);
  return { layer, geometryBarsSpy, geomBars };
}

describe("DrawingLayer framework improvements", () => {
  it("reports 5-edge position cursors including independent entry edge ns-resize and respects dragCursor", () => {
    const { layer } = makeLayer();
    const pos: Drawing = {
      id: "pos1", tool: "long_position", paneId: "price",
      points: [
        { time: 1_000, price: 100 }, // x=50, y=100
        { time: 3_000, price: 120 }, // x=250, y=80
        { time: 3_000, price: 90 },  // x=250, y=110
      ],
      text: null, style: {}, settings: {}, visibility: {}, locked: false, visible: true,
    };
    layer.show([pos], null);
    layer.focus.selected = "pos1";
    // Midpoint of entry edge (150, 100)
    expect(layer.hitTest(150, 100)?.cursorStyle).toBe("ns-resize");
    // Midpoint of left edge (50, 95)
    expect(layer.hitTest(50, 95)?.cursorStyle).toBe("ew-resize");
    // Inside profit body away from edges/handles
    expect(layer.hitTest(100, 90)?.cursorStyle).toBe("move");
    // Active dragCursor locks cursor even away from shape
    layer.focus.dragging = true;
    layer.focus.dragCursor = "ew-resize";
    expect(layer.hitTest(500, 250)?.cursorStyle).toBe("ew-resize");
  });

  it("memoizes volume_profile runtime data across hover/redraw and invalidates when bars or points change", () => {
    const { layer, geomBars } = makeLayer();
    const vp: Drawing = {
      id: "vp1", tool: "volume_profile", paneId: "price",
      points: [{ time: 1_000, price: 100 }, { time: 3_000, price: 110 }],
      text: null, style: {}, settings: { volumeProfileBins: 12 }, visibility: {}, locked: false, visible: true,
    };
    layer.show([vp], null);
    // First hit test builds surface & populates runtimeCache.
    const hit1 = layer.hit(100, 95);
    expect(hit1?.drawing.id).toBe("vp1");

    // Repeated invalidations (pan/zoom/hover) with unchanged drawing & bars reuse cached runtime object.
    const cache = (layer as unknown as { runtimeCache: Map<string, { base: unknown }> }).runtimeCache;
    const cachedBefore = cache.get("vp1")?.base;
    expect(cachedBefore).toBeDefined();
    layer.updateAllViews();
    layer.hit(110, 95);
    expect(cache.get("vp1")?.base).toBe(cachedBefore);

    // Mutating last bar's volume invalidates cache and recomputes.
    geomBars[geomBars.length - 1] = { ...geomBars[geomBars.length - 1], volume: 999 };
    layer.updateAllViews();
    layer.hit(110, 95);
    const afterVol = cache.get("vp1")?.base;
    expect(afterVol).not.toBe(cachedBefore);

    // Mutating only high/low also invalidates cache.
    geomBars[geomBars.length - 1] = { ...geomBars[geomBars.length - 1], high: 130 };
    layer.updateAllViews();
    layer.hit(110, 95);
    expect(cache.get("vp1")?.base).not.toBe(afterVol);
  });

  it("keeps an empty/zero-volume volume_profile visible and selectable via its baseline", () => {
    const { layer } = makeLayer({
      bars: [
        { time: 1_000, open: 100, high: 110, low: 90, close: 105, volume: 0 },
        { time: 2_000, open: 105, high: 115, low: 95, close: 110, volume: 0 },
      ],
    });
    const vp: Drawing = {
      id: "vp-empty", tool: "volume_profile", paneId: "price",
      points: [{ time: 1_000, price: 100 }, { time: 2_000, price: 100 }],
      text: null, style: {}, settings: {}, visibility: {}, locked: false, visible: true,
    };
    layer.show([vp], null);
    // Midpoint of baseline between x=50 and x=150 at y=100 must remain hittable so user can select/drag/delete it.
    expect(layer.hit(100, 100)?.drawing.id).toBe("vp-empty");
  });

  it("handles priceToCoordinate returning null on log scale without clamping volume_profile to y=0", () => {
    const { layer } = makeLayer({
      priceToCoordinate: price => (price < 105 ? null : 200 - price),
    });
    const vp: Drawing = {
      id: "vp-log", tool: "volume_profile", paneId: "price",
      points: [{ time: 1_000, price: 110 }, { time: 3_000, price: 115 }],
      text: null, style: {}, settings: { volumeProfileBins: 6 }, visibility: {}, locked: false, visible: true,
    };
    layer.show([vp], null);
    // Should not throw or invent y=0 bins for prices below 105.
    expect(() => layer.hit(100, 85)).not.toThrow();
    expect(layer.hit(100, 0)).toBeNull();
  });
});

/** WS-31b: an axis whose logical 0 is not the first bar (ChartView.originRow). */
describe("drawings on an axis with an origin", () => {
  it("round-trips a point through the origin, so placement and projection agree", () => {
    const { layer } = makeLayer({ originRow: 500 });
    const point = { time: 2_000, price: 105 };
    const pixel = layer.toPixel(point)!;
    // Bar row 1 is logical 1 - 500 on this axis: the layer projects and reads back through the same origin.
    expect(pixel.x).toBe(50 + (1 - 500) * 100);
    const back = layer.fromPixel(pixel.x, pixel.y)!;
    expect(back.time).toBe(2_000);
    expect(back.price).toBeCloseTo(105);
  });

  it("answers the bar under the pointer by global row, not by the engine logical index", () => {
    const { layer, geomBars } = makeLayer({ originRow: 500 });
    expect(layer.barAt(50 + (1 - 500) * 100)).toEqual(geomBars[1]);
  });

  it("keeps the logical helpers and projected future points in the axis's logical space", () => {
    const { layer } = makeLayer({ originRow: 500 });
    // Bar row 1 is logical 1 - 500 on this axis; the helpers the drawing controller drives agree on that space.
    expect(layer.toLogical(2_000)).toBe(-499);
    expect(layer.maxLogical()).toBe(Number.POSITIVE_INFINITY);
    expect(layer.timeAtLogical(-499)).toBe(2_000);
    expect(layer.snapTimeAtLogical(-499)).toBe(2_000);
    const pixel = layer.toPixel({ time: 2_000, price: 100 })!;
    expect(pixel).toEqual({ x: 50 + (1 - 500) * 100, y: 100 });
    expect(layer.fromPixelClamped(pixel.x, pixel.y)).toEqual({ time: 2_000, price: 100 });
    // A time in the continuous future projects as row 3.5, i.e. logical 3.5 - 500, on the same axis.
    const future = layer.toPixelProjected({ time: 4_500, price: 100 });
    expect(future?.exact).toBe(true);
    expect(future?.pixel.x).toBe(50 + (3.5 - 500) * 100);
  });
});

function rectDrawing(
  id: string,
  from: { logical: number; price: number },
  to: { logical: number; price: number },
  extra: Partial<Drawing> = {},
): Drawing {
  return {
    id, tool: "rect", paneId: "price",
    points: [{ time: 1_000 + from.logical * 1_000, price: from.price }, { time: 1_000 + to.logical * 1_000, price: to.price }],
    text: null, style: {}, settings: {}, visibility: {}, locked: false, visible: true, ...extra,
  };
}

describe("drawing marquee geometry and multi-selection painting", () => {
  it("drawingsInRect answers intersecting and boundary-touching drawings, extended rays and volume profiles, never hidden ones", () => {
    const { layer } = makeLayer();
    // x = 50 + logical * 100, y = 200 - price.
    const r1 = rectDrawing("r1", { logical: 0, price: 120 }, { logical: 1, price: 100 }); // x 50..150, y 80..100
    const r2 = rectDrawing("r2", { logical: 1, price: 160 }, { logical: 2, price: 140 }); // x 150..250, y 40..60
    const hidden = rectDrawing("hidden", { logical: 5, price: 120 }, { logical: 6, price: 100 }, { visible: false }); // x 550..650, y 80..100
    // A ray from x=50 toward x=150 extends to the right edge of the pane at y=30: its painted figure is its bounds.
    const ray: Drawing = {
      id: "ray", tool: "ray", paneId: "price",
      points: [{ time: 1_000, price: 170 }, { time: 2_000, price: 170 }],
      text: null, style: {}, settings: {}, visibility: {}, locked: false, visible: true,
    };
    // Volume profile between bars 3000..4000 (x 250..350), prices 90..120 (y 80..110).
    const vp: Drawing = {
      id: "vp", tool: "volume_profile", paneId: "price",
      points: [{ time: 3_000, price: 90 }, { time: 4_000, price: 120 }],
      text: null, style: {}, settings: { volumeProfileBins: 6 }, visibility: {}, locked: false, visible: true,
    };
    layer.show([r1, r2, hidden, ray, vp], null);
    const ids = (x0: number, y0: number, x1: number, y1: number) => layer.drawingsInRect(x0, y0, x1, y1).map(item => item.id);
    expect(ids(40, 72, 60, 88)).toEqual(["r1"]);
    // Boundary: a rectangle ending exactly on the drawing's left edge or bottom edge still selects it.
    expect(ids(10, 75, 50, 85)).toEqual(["r1"]);
    expect(ids(10, 75, 49, 85)).toEqual([]);
    expect(ids(60, 100, 100, 130)).toEqual(["r1"]);
    expect(ids(140, 45, 160, 80)).toEqual(["r1", "r2"]);
    // Hidden drawings are not in the surfaces at all.
    expect(ids(560, 85, 640, 95)).toEqual([]);
    // The ray is selected where it is drawn far from its anchors.
    expect(ids(400, 25, 500, 35)).toEqual(["ray"]);
    // The volume profile is selected over its histogram bins.
    expect(ids(300, 85, 340, 105)).toEqual(["vp"]);
  });

  it("includes text-only drawings by their painted label bounds", () => {
    const { layer } = makeLayer();
    const text: Drawing = {
      id: "txt", tool: "text", paneId: "price", points: [{ time: 1_000, price: 100 }],
      text: "Hello", style: {}, settings: {}, visibility: {}, locked: false, visible: true,
    };
    layer.show([text], null);
    // Anchor at x=50, y=100 (baseline bottom): the label runs right to about x=86 and up 12px to y=88.
    expect(layer.drawingsInRect(60, 88, 90, 99).map(item => item.id)).toEqual(["txt"]);
    expect(layer.drawingsInRect(0, 0, 40, 50)).toEqual([]);
  });

  it("paints a marquee overlay and highlights every selected drawing while handles and axis labels stay on the primary", () => {
    const { layer } = makeLayer();
    const r1 = rectDrawing("r1", { logical: 0, price: 120 }, { logical: 1, price: 100 });
    const r2 = rectDrawing("r2", { logical: 1, price: 160 }, { logical: 2, price: 140 });
    layer.show([r1, r2], null);
    layer.focus.selected = "r1";
    layer.focus.selectedIds = ["r1"];
    expect(layer.priceAxisViews().map(view => view.text())).toEqual(["120.00", "100.00"]);
    // With r2 also selected the primary stays r1: no axis labels for r2's 140/160.
    layer.focus.selectedIds = ["r1", "r2"];
    layer.redraw();
    expect(layer.priceAxisViews().map(view => view.text())).toEqual(["120.00", "100.00"]);
    const draw = () => {
      const fillRects: unknown[][] = [], strokeRects: unknown[][] = [], arcs: unknown[][] = [];
      const context = {
        save: vi.fn(), restore: vi.fn(), setLineDash: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(),
        closePath: vi.fn(), stroke: vi.fn(), strokeRect: (...args: unknown[]) => strokeRects.push(args),
        fillRect: (...args: unknown[]) => fillRects.push(args), arc: (...args: unknown[]) => arcs.push(args),
        translate: vi.fn(), rotate: vi.fn(), fillText: vi.fn(), fill: vi.fn(),
        fillStyle: "", strokeStyle: "", lineWidth: 1, lineCap: "round", lineJoin: "round", font: "", textAlign: "left", textBaseline: "bottom",
      };
      layer.paneViews()[0].renderer()!.draw({ useMediaCoordinateSpace: (fn: (scope: { context: typeof context }) => void) => fn({ context }) } as never);
      return { fillRects, strokeRects, arcs };
    };
    layer.focus.selectedIds = ["r1"];
    layer.redraw();
    const single = draw();
    layer.focus.selectedIds = ["r1", "r2"];
    layer.redraw();
    const multi = draw();
    // Selection boxes add one fill and one rim per selected drawing; handles stay on r1 only.
    expect(multi.fillRects.length - single.fillRects.length).toBe(2);
    expect(multi.strokeRects.length - single.strokeRects.length).toBe(2);
    expect(single.arcs.length).toBeGreaterThan(0);
    expect(multi.arcs.length).toBe(single.arcs.length);
    // A marquee overlay paints one fill and one dashed rim and keeps the crosshair over drawings.
    layer.setMarquee({ x0: 100, y0: 50, x1: 20, y1: 150 });
    expect(layer.marqueeRect).toEqual({ x0: 100, y0: 50, x1: 20, y1: 150 });
    expect(layer.hitTest(100, 90)?.cursorStyle).toBe("crosshair");
    const withMarquee = draw();
    expect(withMarquee.fillRects.length - multi.fillRects.length).toBe(1);
    expect(withMarquee.strokeRects.length - multi.strokeRects.length).toBe(1);
    layer.setMarquee(null);
    expect(layer.marqueeRect).toBeNull();
    expect(layer.hitTest(100, 90)?.cursorStyle).toBe("move");
  });
});
