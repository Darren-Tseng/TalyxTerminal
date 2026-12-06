import { beforeEach, describe, expect, it } from "vitest";
import { DrawingController, type DrawingCommand, type DrawingOptions, type DrawingSurface } from "./controller";
import type { DrawingLayer } from "../engine/drawingLayer";
import type { Drawing } from "./types";

/* The controller listens on the chart element and, while a gesture runs, on document. These stubs let the tests press the
   chart without a browser; a one-click tool (a horizontal line, a position) commits on that press. */
function elementStub() {
  const handlers = new Map<string, (event: Record<string, unknown>) => void>();
  const element = {
    addEventListener: (type: string, handler: (event: Record<string, unknown>) => void) => { handlers.set(type, handler); },
    removeEventListener: (type: string) => { handlers.delete(type); },
    focus: () => {},
    style: {},
  } as unknown as HTMLElement;
  return {
    element,
    fire: (type: string, event: Record<string, unknown> = {}) =>
      handlers.get(type)?.({ button: 0, shiftKey: false, stopPropagation: () => {}, preventDefault: () => {}, ...event }),
  };
}

function layerStub() {
  return {
    focus: { selected: null, hovered: null, hoveredHandle: null, dragging: false, dragCursor: null },
    width: 600,
    height: 300,
    barSpacing: () => 5,
    toPixel: (point: { price: number }) => ({ x: 20, y: point.price }),
    fromPixel: (x: number, y: number) => ({ time: 1_000 + Math.round(x), price: y }),
    barAt: () => null,
    priceToY: (price: number) => price,
    setPreview: () => {},
    redraw: () => {},
    drawing: () => undefined,
    hit: () => null,
  } as unknown as DrawingLayer;
}

function mounted(options: DrawingOptions) {
  const { element, fire } = elementStub();
  const layer = layerStub();
  const commands: DrawingCommand[] = [];
  const surface = {
    element,
    paneAt: () => ({ pane: 0, paneId: "price", x: 20, y: 100 }),
    local: () => ({ pane: 0, paneId: "price", x: 20, y: 100 }),
    layer: () => layer,
    layers: () => [layer],
  } as unknown as DrawingSurface;
  const controller = new DrawingController(surface, {
    commit: async next => { commands.push(...next); return true; },
    select: () => {}, toolDone: () => {}, open: () => {}, menu: () => {},
  }, options);
  return { controller, fire, commands };
}

const added = (commands: DrawingCommand[]): Drawing => {
  const command = commands.find(item => item.type === "drawing.add");
  if (command?.type !== "drawing.add") throw new Error("no drawing was added");
  return command.value;
};

describe("a continuous tool commits the pointer's path", () => {
  it("samples through the surface's freehand point, drops too-close moves and keeps the hand's place in the bar", () => {
    const { element, fire } = elementStub();
    const layer = layerStub();
    const commands: DrawingCommand[] = [];
    const handlers = new Map<string, (event: Record<string, unknown>) => void>();
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        addEventListener: (type: string, handler: (event: Record<string, unknown>) => void) => { handlers.set(type, handler); },
        removeEventListener: (type: string) => { handlers.delete(type); },
      },
    });
    const move = (clientX: number, clientY: number) =>
      handlers.get("mousemove")?.({ buttons: 1, clientX, clientY, shiftKey: false, stopPropagation: () => {}, preventDefault: () => {} });
    const surface = {
      element,
      paneAt: (clientX: number, clientY: number) => ({ pane: 0, paneId: "price", x: clientX, y: clientY }),
      local: (_pane: number, clientX: number, clientY: number) => ({ pane: 0, paneId: "price", x: clientX, y: clientY }),
      layer: () => layer,
      layers: () => [layer],
      // Not a whole bar: the stroke keeps the pointer's own instant.
      freehandPoint: (_pane: number, x: number, y: number) => ({ time: 1_000 + Math.round(x), price: 100 - y }),
    } as unknown as DrawingSurface;
    const controller = new DrawingController(surface, {
      commit: async next => { commands.push(...next); return true; },
      select: () => {}, toolDone: () => {}, open: () => {}, menu: () => {},
    }, { magnet: "off", weakRange: 30, strongRange: 120, keepDrawing: false });
    controller.arm("brush");
    fire("mousedown", { clientX: 10, clientY: 10 });
    move(20, 10);
    move(21, 10);
    move(35, 20);
    handlers.get("mouseup")?.({ button: 0 });
    const drawing = added(commands);
    expect(drawing.points).toEqual([
      { time: 1_010, price: 90 },
      { time: 1_020, price: 90 },
      { time: 1_035, price: 80 },
    ]);
  });
});

describe("a new drawing starts from the tool's last look", () => {
  beforeEach(() => {
    // The controller removes its document listeners when a gesture ends; the gesture itself never needs a real document.
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: { addEventListener: () => {}, removeEventListener: () => {} },
    });
  });

  it("seeds the style and settings the chart remembered for the tool", () => {
    const { controller, fire, commands } = mounted({
      magnet: "off", weakRange: 30, strongRange: 120, keepDrawing: false,
      defaults: { hline: { style: { color: "#ff0000", lineWidth: 3 }, settings: { showPriceLabels: true } } },
    });
    controller.arm("hline");
    fire("mousedown");
    const drawing = added(commands);
    expect(drawing.tool).toBe("hline");
    expect(drawing.style).toEqual({ color: "#ff0000", lineWidth: 3 });
    expect(drawing.settings).toEqual({ showPriceLabels: true });
  });

  it("seeds a one-click position whole, with its own look and its three points", () => {
    const { controller, fire, commands } = mounted({
      magnet: "off", weakRange: 30, strongRange: 120, keepDrawing: false,
      defaults: { long_position: { style: { color: "#123456" }, settings: { textPosition: "left", showBorder: false, showCost: false } } },
    });
    controller.arm("long_position");
    fire("mousedown");
    const drawing = added(commands);
    expect(drawing.points).toHaveLength(3);
    // The stub pane is 600px wide and its bars are 5px: 20 bars is 100px, raised to the 120px floor, so the target and the
    // stop sit 120px right of the entry (time 1020 -> 1140).
    expect(drawing.points.map(point => point.time)).toEqual([1_020, 1_140, 1_140]);
    expect(drawing.style).toEqual({ color: "#123456" });
    expect(drawing.settings).toEqual({ textPosition: "left", showBorder: false, showCost: false });
  });

  it("keeps the old empty look when the chart has no remembered look (backward compatible)", () => {
    const { controller, fire, commands } = mounted({ magnet: "off", weakRange: 30, strongRange: 120, keepDrawing: false });
    controller.arm("hline");
    fire("mousedown");
    const drawing = added(commands);
    expect(drawing.style).toEqual({});
    expect(drawing.settings).toEqual({});
  });

  it("reads a getter each time, so a look changed between two drawings is used", () => {
    let look = { hline: { style: { color: "#111111" } } };
    const { controller, fire, commands } = mounted({
      magnet: "off", weakRange: 30, strongRange: 120, keepDrawing: false, defaults: () => look,
    });
    controller.arm("hline");
    fire("mousedown");
    look = { hline: { style: { color: "#222222" } } };
    controller.arm("hline");
    fire("mousedown");
    const styles = commands.flatMap(command => command.type === "drawing.add" ? [command.value.style] : []);
    expect(styles).toEqual([{ color: "#111111" }, { color: "#222222" }]);
  });
});

/* An interactive layer stub for drags: it answers the drawing's hit, remembers the preview the controller sets and maps
   pixels to points and back, so a press, a move and a release can run without a browser. */
function dragLayer(
  drawing: Drawing,
  options: {
    hit?: { drawing: Drawing; hit: unknown };
    volumeProfilePoc?: (tool: string, points: Drawing["points"], settings: Drawing["settings"]) => number | null;
  } = {},
) {
  let preview: Drawing | null = null;
  const layer = {
    focus: { selected: null, hovered: null, hoveredHandle: null, dragging: false, dragCursor: null },
    width: 600,
    height: 300,
    barSpacing: () => 5,
    toPixel: (point: { price: number }) => ({ x: 20, y: point.price }),
    fromPixel: (x: number, y: number) => ({ time: 1_000 + Math.round(x), price: y }),
    barAt: () => null,
    priceToY: (price: number) => price,
    setPreview: (next: Drawing | null) => { preview = next; },
    get previewDrawing() { return preview; },
    redraw: () => {},
    drawing: () => undefined,
    hit: () => options.hit ?? null,
    volumeProfilePoc: options.volumeProfilePoc ?? (() => null),
  };
  return layer as unknown as DrawingLayer;
}

function dragHarness(layer: DrawingLayer) {
  const { element, fire } = elementStub();
  const documentHandlers = new Map<string, (event: Record<string, unknown>) => void>();
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      addEventListener: (type: string, handler: (event: Record<string, unknown>) => void) => { documentHandlers.set(type, handler); },
      removeEventListener: (type: string) => { documentHandlers.delete(type); },
    },
  });
  const commands: DrawingCommand[] = [];
  const surface = {
    element,
    paneAt: (clientX: number, clientY: number) => ({ pane: 0, paneId: "price", x: clientX, y: clientY }),
    local: (_pane: number, clientX: number, clientY: number) => ({ pane: 0, paneId: "price", x: clientX, y: clientY }),
    layer: () => layer,
    layers: () => [layer],
  } as unknown as DrawingSurface;
  const controller = new DrawingController(surface, {
    commit: async next => { commands.push(...next); return true; },
    select: () => {}, toolDone: () => {}, open: () => {}, menu: () => {},
  }, { magnet: "off", weakRange: 30, strongRange: 120, keepDrawing: false });
  const fireDocument = (type: string, event: Record<string, unknown> = {}) =>
    documentHandlers.get(type)?.({ buttons: 1, shiftKey: false, stopPropagation: () => {}, preventDefault: () => {}, ...event });
  const drag = (from: { x: number; y: number }, to: { x: number; y: number }) => {
    fire("mousedown", { clientX: from.x, clientY: from.y });
    fireDocument("mousemove", { clientX: to.x, clientY: to.y });
    fireDocument("mouseup", { button: 0 });
  };
  return { controller, fire, fireDocument, drag, commands };
}

function drawingOf(tool: Drawing["tool"], points: Drawing["points"]): Drawing {
  return { id: "d1", tool, paneId: "price", points, style: {}, settings: {}, visibility: {}, locked: false, visible: true };
}

const positionDrawing = () => drawingOf("long_position", [
  { time: 0, price: 100 }, { time: 1000, price: 120 }, { time: 1000, price: 90 },
]);

const onlyPoints = (commands: DrawingCommand[]): Drawing["points"] => {
  const command = commands.find(item => item.type === "drawing.update");
  if (command?.type !== "drawing.update") throw new Error("no drawing was updated");
  return command.patch.points;
};

describe("a position is resized by dragging its edges", () => {
  it("moves only the target price when the top edge is dragged", () => {
    const drawing = positionDrawing();
    const layer = dragLayer(drawing, {
      hit: { drawing, hit: { kind: "handle", handle: { id: "derived:edge:top", kind: "derived", role: "target edge", edge: "top", point: { x: 160, y: 120 } } } },
    });
    const { drag, commands } = dragHarness(layer);
    drag({ x: 160, y: 120 }, { x: 160, y: 140 });
    expect(onlyPoints(commands)).toEqual([
      { time: 0, price: 100 }, { time: 1000, price: 140 }, { time: 1000, price: 90 },
    ]);
  });

  it("moves only the stop price when the bottom edge is dragged", () => {
    const drawing = positionDrawing();
    const layer = dragLayer(drawing, {
      hit: { drawing, hit: { kind: "handle", handle: { id: "derived:edge:bottom", kind: "derived", role: "stop edge", edge: "bottom", point: { x: 160, y: 90 } } } },
    });
    const { drag, commands } = dragHarness(layer);
    drag({ x: 160, y: 90 }, { x: 160, y: 70 });
    expect(onlyPoints(commands)).toEqual([
      { time: 0, price: 100 }, { time: 1000, price: 120 }, { time: 1000, price: 70 },
    ]);
  });

  it("moves only the entry time when the left edge is dragged", () => {
    const drawing = positionDrawing();
    const layer = dragLayer(drawing, {
      hit: { drawing, hit: { kind: "handle", handle: { id: "derived:edge:left", kind: "derived", role: "entry time edge", edge: "left", point: { x: 20, y: 105 } } } },
    });
    const { drag, commands } = dragHarness(layer);
    drag({ x: 20, y: 105 }, { x: 60, y: 105 });
    expect(onlyPoints(commands)).toEqual([
      { time: 1060, price: 100 }, { time: 1000, price: 120 }, { time: 1000, price: 90 },
    ]);
  });

  it("stretches both the target and the stop time when the right edge is dragged", () => {
    const drawing = positionDrawing();
    const layer = dragLayer(drawing, {
      hit: { drawing, hit: { kind: "handle", handle: { id: "derived:edge:right", kind: "derived", role: "target time edge", edge: "right", point: { x: 220, y: 105 } } } },
    });
    const { drag, commands } = dragHarness(layer);
    drag({ x: 220, y: 105 }, { x: 260, y: 105 });
    expect(onlyPoints(commands)).toEqual([
      { time: 0, price: 100 }, { time: 1260, price: 120 }, { time: 1260, price: 90 },
    ]);
  });

  it("still moves the whole box when the press is inside it", () => {
    const drawing = positionDrawing();
    const layer = dragLayer(drawing, {
      hit: { drawing, hit: { kind: "geometry", geometry: { figureIndex: 0, figureKey: null, distance: 0 } } },
    });
    const { drag, commands } = dragHarness(layer);
    drag({ x: 100, y: 100 }, { x: 120, y: 100 });
    // Whole-bar steps sideways: all three points move one 5px bar step for every 5px of pointer travel.
    expect(onlyPoints(commands)).toEqual([
      { time: 1040, price: 100 }, { time: 1040, price: 120 }, { time: 1040, price: 90 },
    ]);
  });
});

describe("cancelling a drag restores the layer's idle state", () => {
  it("clears the dragging flag and the preview without committing when Esc interrupts a drag", () => {
    const drawing = positionDrawing();
    const layer = dragLayer(drawing, {
      hit: { drawing, hit: { kind: "handle", handle: { id: "derived:edge:top", kind: "derived", role: "target edge", edge: "top", point: { x: 160, y: 120 } } } },
    });
    const { fire, fireDocument, commands } = dragHarness(layer);
    fire("mousedown", { clientX: 160, clientY: 120 });
    fireDocument("mousemove", { clientX: 160, clientY: 140 });
    expect(layer.focus.dragging).toBe(true);
    expect(layer.previewDrawing).not.toBeNull();
    fire("keydown", { key: "Escape" });
    // A leaked dragging flag would keep a volume profile's handles off its POC line and the cursor grabbing.
    expect(layer.focus.dragging).toBe(false);
    expect(layer.previewDrawing).toBeNull();
    expect(commands).toHaveLength(0);
  });
});

describe("a drag keeps the grabbed handle's cursor", () => {
  const hitOf = (handle: Record<string, unknown>) => ({ kind: "handle", handle });
  const edge = (direction: "top" | "bottom" | "left" | "right") =>
    hitOf({ id: `derived:edge:${direction}`, kind: "derived", role: `${direction} edge`, edge: direction, point: { x: 160, y: 120 } });

  it("holds a price edge's up/down cursor for the whole drag and drops it on release", () => {
    const drawing = positionDrawing();
    const layer = dragLayer(drawing, { hit: { drawing, hit: edge("top") } });
    const { fire, fireDocument } = dragHarness(layer);
    fire("mousedown", { clientX: 160, clientY: 120 });
    expect(layer.focus.dragCursor).toBe("ns-resize");
    fireDocument("mousemove", { clientX: 160, clientY: 140 });
    expect(layer.focus.dragCursor).toBe("ns-resize");
    fireDocument("mouseup", { button: 0 });
    expect(layer.focus.dragCursor).toBeNull();
  });

  it("holds a time edge's sideways cursor", () => {
    const drawing = positionDrawing();
    const layer = dragLayer(drawing, { hit: { drawing, hit: edge("left") } });
    const { fire } = dragHarness(layer);
    fire("mousedown", { clientX: 20, clientY: 105 });
    expect(layer.focus.dragCursor).toBe("ew-resize");
  });

  it("grabs while the whole box is dragged", () => {
    const drawing = positionDrawing();
    const layer = dragLayer(drawing, {
      hit: { drawing, hit: { kind: "geometry", geometry: { figureIndex: 0, figureKey: null, distance: 0 } } },
    });
    const { fire } = dragHarness(layer);
    fire("mousedown", { clientX: 100, clientY: 100 });
    expect(layer.focus.dragCursor).toBe("grabbing");
  });

  it("drops the cursor when Esc cancels the drag, like the dragging flag", () => {
    const drawing = positionDrawing();
    const layer = dragLayer(drawing, { hit: { drawing, hit: edge("bottom") } });
    const { fire, fireDocument } = dragHarness(layer);
    fire("mousedown", { clientX: 160, clientY: 90 });
    fireDocument("mousemove", { clientX: 160, clientY: 70 });
    expect(layer.focus.dragCursor).toBe("ns-resize");
    fire("keydown", { key: "Escape" });
    expect(layer.focus.dragCursor).toBeNull();
  });
});

describe("a volume profile's two points return to its point of control", () => {
  it("writes the point of control into both prices when the drawing is finished", () => {
    const layer = dragLayer(drawingOf("volume_profile", []), { volumeProfilePoc: () => 101.5 });
    const { controller, fire, commands } = dragHarness(layer);
    controller.arm("volume_profile");
    fire("mousedown", { clientX: 20, clientY: 100 });
    fire("mousedown", { clientX: 20, clientY: 100 });
    expect(added(commands).points).toEqual([
      { time: 1020, price: 101.5 }, { time: 1020, price: 101.5 },
    ]);
  });

  it("keeps the placed prices when the range has no volume to build a point of control from", () => {
    const layer = dragLayer(drawingOf("volume_profile", []), { volumeProfilePoc: () => null });
    const { controller, fire, commands } = dragHarness(layer);
    controller.arm("volume_profile");
    fire("mousedown", { clientX: 20, clientY: 100 });
    fire("mousedown", { clientX: 20, clientY: 100 });
    expect(added(commands).points).toEqual([
      { time: 1020, price: 100 }, { time: 1020, price: 100 },
    ]);
  });

  it("writes the point of control back into both prices when a handle drag is released", () => {
    const drawing = drawingOf("volume_profile", [{ time: 0, price: 50 }, { time: 1000, price: 60 }]);
    const layer = dragLayer(drawing, {
      hit: { drawing, hit: { kind: "handle", handle: { id: "anchor:0", kind: "anchor", role: "range start", point: { x: 20, y: 50 } } } },
      volumeProfilePoc: () => 55,
    });
    const { drag, commands } = dragHarness(layer);
    drag({ x: 20, y: 50 }, { x: 20, y: 70 });
    expect(onlyPoints(commands)).toEqual([
      { time: 1020, price: 55 }, { time: 1000, price: 55 },
    ]);
  });
});
