/* The drawing layer keeps a volume profile's two anchors on its point-of-control line: the handles are the profile's ends
   while the drawing is idle, and stay free under the pointer while it is dragged. The layer's chart is faked here: prices
   map to pixels one to one, and times map to bar positions a thousand milliseconds apart. */
import { describe, expect, it } from "vitest";

import { DrawingLayer } from "../engine/drawingLayer";
import type { Drawing, GeometryBar } from "./types";
import { buildVolumeProfile } from "./volumeProfile";

const bars: GeometryBar[] = [
  { time: 0, open: 100, high: 101, low: 100, close: 101, volume: 10 },
  { time: 1000, open: 101, high: 102, low: 101, close: 102, volume: 30 },
  { time: 2000, open: 102, high: 103, low: 102, close: 103, volume: 20 },
];

/** A layer over a 400x200 pane: logical x is ten pixels a bar, and price 200 is the top pixel row. */
function layerOver(paneBars: readonly GeometryBar[]): DrawingLayer {
  const chart = {
    timeScale: () => ({
      width: () => 400,
      options: () => ({ barSpacing: 10 }),
      logicalToCoordinate: (logical: number) => logical * 10,
      coordinateToLogical: (x: number) => x / 10,
      getVisibleLogicalRange: () => ({ from: 0, to: 40 }),
    }),
    priceScale: () => ({}),
  };
  const series = {
    priceToCoordinate: (price: number) => 200 - price,
    coordinateToPrice: (y: number) => 200 - y,
    getPane: () => ({ getHeight: () => 200 }),
  };
  const context = {
    timeMap: () => ({ toLogical: (time: number) => time / 1000, snapTime: (logical: number) => Math.round(logical) * 1000 }),
    geometryBars: () => paneBars,
    formatTime: (time: number) => String(time),
    formatPrice: (price: number) => String(price),
    colors: { accent: "#cc0000", series: ["#cc0000"], handleFill: "#000000" },
    pointValue: null,
  };
  const layer = new DrawingLayer(context as never);
  layer.attached({ chart, series, requestUpdate: () => {} } as never);
  return layer;
}

function profileDrawing(points: Drawing["points"]): Drawing {
  return { id: "vp", tool: "volume_profile", paneId: "price", points, style: {}, settings: {}, visibility: {}, locked: false, visible: true };
}

describe("the drawing layer anchors a volume profile's handles to its POC line", () => {
  const points = [{ time: 0, price: 90 }, { time: 2000, price: 110 }];
  const profile = buildVolumeProfile(points.map((point) => ({ timestamp: point.time, value: point.price })), bars)!;
  const pocY = 200 - profile.pocPrice;

  it("puts both anchor handles on the point of control even when the old drawing's prices are elsewhere", () => {
    const layer = layerOver(bars);
    layer.focus.selected = "vp";
    layer.show([profileDrawing(points)]);
    // The drawing's ends are at x 0 and 20; the profile's prices would put them at y 110 and 90, away from the POC.
    expect(layer.hit(0, pocY)).toMatchObject({ drawing: { id: "vp" }, hit: { kind: "handle", handle: { id: "anchor:0" } } });
    expect(layer.hit(20, pocY)).toMatchObject({ drawing: { id: "vp" }, hit: { kind: "handle", handle: { id: "anchor:1" } } });
    expect(layer.hit(0, 200 - 90)?.hit.kind).not.toBe("handle");
  });

  it("lets the handles follow the preview freely while the drawing is dragged", () => {
    const layer = layerOver(bars);
    layer.focus.selected = "vp";
    layer.show([profileDrawing(points)]);
    expect(layer.hit(0, pocY)?.hit.kind).toBe("handle");
    layer.focus.dragging = true;
    layer.redraw();
    // Dragging: the handles are the drawing's own ends again (their prices, not the POC row).
    expect(layer.hit(0, pocY)?.hit.kind).not.toBe("handle");
    expect(layer.hit(0, 200 - 90)?.hit).toMatchObject({ kind: "handle", handle: { id: "anchor:0" } });
  });

  it("leaves the handles on the drawing's ends when no bar with volume falls in the range", () => {
    const empty = layerOver(bars);
    empty.focus.selected = "vp";
    empty.show([profileDrawing([{ time: 5000, price: 90 }, { time: 7000, price: 110 }])]);
    expect(empty.hit(50, 200 - 90)).toMatchObject({ hit: { kind: "handle", handle: { id: "anchor:0" } } });
    expect(empty.hit(70, 200 - 110)).toMatchObject({ hit: { kind: "handle", handle: { id: "anchor:1" } } });
  });
});
