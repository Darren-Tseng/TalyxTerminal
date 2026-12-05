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
    focus: { selected: null, hovered: null, hoveredHandle: null, dragging: false },
    height: 300,
    barSpacing: () => 5,
    toPixel: (point: { price: number }) => ({ x: 20, y: point.price }),
    fromPixel: (_x: number, y: number) => ({ time: 1_000, price: y }),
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
