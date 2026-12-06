/* What lightweight-charts turns into the pointer's cursor: a position tool's price edges ask for an up/down resize, its
   time edges a sideways one, its body the move cursor, other point handles the plain pointer, and a running drag keeps the
   grabbed edge's cursor even after the pointer left the shape. The chart is faked like the volume-profile anchor test. */
import { describe, expect, it } from "vitest";

import type { Drawing } from "../drawings/types";
import { DrawingLayer } from "./drawingLayer";

/** A layer over a 400x200 pane: logical x is ten pixels a bar, and price 200 is the top pixel row (so y = 200 - price). */
function layerOver(): DrawingLayer {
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
    geometryBars: () => [],
    formatTime: (time: number) => String(time),
    formatPrice: (price: number) => String(price),
    colors: { accent: "#cc0000", series: ["#cc0000"], handleFill: "#000000" },
    pointValue: null,
  };
  const layer = new DrawingLayer(context as never);
  layer.attached({ chart, series, requestUpdate: () => {} } as never);
  return layer;
}

function drawingOf(tool: Drawing["tool"], points: Drawing["points"]): Drawing {
  return { id: "d1", tool, paneId: "price", points, style: {}, settings: {}, visibility: {}, locked: false, visible: true };
}

/** Entry at (0, 50), target at (20, 20), stop at (20, 80): a box 20px wide and 60px tall. */
const position = () => drawingOf("long_position", [
  { time: 0, price: 150 }, { time: 2000, price: 180 }, { time: 2000, price: 120 },
]);

function selected(drawing: Drawing): DrawingLayer {
  const layer = layerOver();
  layer.focus.selected = drawing.id;
  layer.show([drawing]);
  return layer;
}

describe("the cursor a position tool's hit test asks for", () => {
  it("resizes up/down on the target and stop rows", () => {
    const layer = selected(position());
    expect(layer.hitTest(10, 20)).toMatchObject({ externalId: "d1", cursorStyle: "ns-resize" });
    expect(layer.hitTest(10, 80)).toMatchObject({ cursorStyle: "ns-resize" });
  });

  it("resizes sideways on the entry and target time columns", () => {
    const layer = selected(position());
    expect(layer.hitTest(0, 50)).toMatchObject({ cursorStyle: "ew-resize" });
    expect(layer.hitTest(20, 50)).toMatchObject({ cursorStyle: "ew-resize" });
  });

  it("moves the whole box from inside it", () => {
    expect(selected(position()).hitTest(10, 50)).toMatchObject({ externalId: "d1", cursorStyle: "move" });
  });

  it("keeps the plain pointer on a tool's point handles", () => {
    const line = drawingOf("trendline", [{ time: 0, price: 150 }, { time: 2000, price: 100 }]);
    expect(selected(line).hitTest(0, 50)).toMatchObject({ cursorStyle: "pointer" });
  });

  it("answers nothing away from the drawing when no drag runs", () => {
    expect(selected(position()).hitTest(300, 150)).toBeNull();
  });
});

describe("a running drag holds its cursor", () => {
  it("keeps the grabbed edge's direction under the pointer, even away from the drawing", () => {
    const layer = selected(position());
    layer.focus.dragging = true;
    layer.focus.dragCursor = "ns-resize";
    expect(layer.hitTest(300, 150)).toMatchObject({ externalId: "d1", cursorStyle: "ns-resize" });
    expect(layer.hitTest(10, 50)).toMatchObject({ cursorStyle: "ns-resize" });
  });

  it("grabs while the whole box is dragged", () => {
    const layer = selected(position());
    layer.focus.dragging = true;
    layer.focus.dragCursor = "grabbing";
    expect(layer.hitTest(10, 50)).toMatchObject({ cursorStyle: "grabbing" });
  });

  it("goes back to the hover's cursor once the drag is over", () => {
    const layer = selected(position());
    layer.focus.dragging = true;
    layer.focus.dragCursor = "ns-resize";
    layer.focus.dragging = false;
    layer.focus.dragCursor = null;
    expect(layer.hitTest(10, 50)).toMatchObject({ cursorStyle: "move" });
  });
});
