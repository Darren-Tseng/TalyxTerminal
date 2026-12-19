import { afterEach, describe, expect, it, vi } from "vitest";
import type { IChartApiBase, ISeriesApi, SeriesType } from "lightweight-charts";
import type { ModuleContext } from "@talyx/sdk";
import { DrawingController, type DrawingSurface, type PaneHit } from "./controller";
import type { Drawing, GeometryBar, Point } from "./types";
import { DrawingLayer } from "../engine/drawingLayer";
import { TimeMap, type FutureBars } from "../engine/timeMap";
import type { Bars } from "../engine/bars";
import type { ChartColors } from "../engine/theme";
import type { ChartDocument, ChartState, Command } from "../wire";
import { chartEntry, commit, pruneDrawingSelection, selectDrawing, selectDrawings, selectedDrawingIdsOf, store, type ChartEntry } from "../store";

const COLORS: ChartColors = {
  background: "#000", text: "#fff", textStrong: "#fff", textMuted: "#888", grid: "#111", font: "sans-serif", fontSize: 12,
  vertGrid: "#111", horzGrid: "#111", crosshair: "#888", crosshairLabel: "#222",
  separator: "#222", watermark: "#333", accent: "#f90", tooltipFill: "#111", clear: "transparent", handleFill: "#000",
  up: "#0f0", down: "#f00", borderUp: "#0f0", borderDown: "#f00", wickUp: "#0f0", wickDown: "#f00",
  series: ["#f90"],
};

function fakeTarget() {
  const listeners = new Map<string, Set<EventListener>>();
  return {
    style: { cursor: "" },
    clientWidth: 600,
    focus: vi.fn(),
    addEventListener(type: string, fn: EventListener) {
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn);
    },
    emit(type: string, payload: Record<string, unknown> = {}) {
      const event = {
        type,
        button: 0,
        buttons: 1,
        detail: 1,
        clientX: 0,
        clientY: 0,
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        key: "",
        stopPropagation: vi.fn(),
        stopImmediatePropagation: vi.fn(),
        preventDefault: vi.fn(),
        ...payload,
      };
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event as unknown as Event);
      return event;
    },
  };
}

const originalDocument = globalThis.document;
const originalWindow = (globalThis as Record<string, unknown>).window;

afterEach(() => {
  if (originalDocument === undefined) delete (globalThis as Record<string, unknown>).document;
  else globalThis.document = originalDocument;
  if (originalWindow === undefined) delete (globalThis as Record<string, unknown>).window;
  else (globalThis as Record<string, unknown>).window = originalWindow;
});

const TIME0 = 1_000_000;
const BAR = 60_000;
const at = (logical: number) => TIME0 + logical * BAR;

/** A rectangle at x = 50 + logical * 50 and y = 200 - price (spacing 50, height 300, 10 minutely bars). */
function rect(id: string, fromLogical: number, toLogical: number, high = 120, low = 100, extra: Partial<Drawing> = {}): Drawing {
  return {
    id, tool: "rect", paneId: "price",
    points: [{ time: at(fromLogical), price: high }, { time: at(toLogical), price: low }],
    text: null, style: {}, settings: {}, visibility: {}, locked: false, visible: true, ...extra,
  };
}

function makeHarness(options: { drawings?: Drawing[]; future?: FutureBars } = {}) {
  const docTarget = fakeTarget();
  const windowTarget = fakeTarget();
  globalThis.document = docTarget as unknown as Document;
  (globalThis as Record<string, unknown>).window = windowTarget;
  const element = fakeTarget();
  const spacing = 50;
  const geomBars: GeometryBar[] = Array.from({ length: 10 }, (_, idx) => ({
    time: TIME0 + idx * BAR,
    open: 100 + idx, high: 110 + idx, low: 90 + idx, close: 105 + idx, volume: 100 + idx * 10,
  }));
  const rawBars: Bars = {
    time: geomBars.map(bar => bar.time),
    closeTime: geomBars.map(bar => bar.time + BAR),
    open: geomBars.map(bar => bar.open),
    high: geomBars.map(bar => bar.high),
    low: geomBars.map(bar => bar.low),
    close: geomBars.map(bar => bar.close),
    volume: geomBars.map(bar => bar.volume),
  };
  const future: FutureBars = options.future ?? { kind: "continuous", step: BAR };
  const timeMap = new TimeMap(rawBars, future);
  const layer = new DrawingLayer({
    timeMap: () => timeMap,
    originRow: () => 0,
    geometryBars: () => geomBars,
    colors: COLORS,
    formatTime: time => String(time),
    formatPrice: price => price.toFixed(2),
    pointValue: 1,
  });
  const series = {
    priceToCoordinate: (price: number) => 200 - price,
    coordinateToPrice: (y: number) => 200 - y,
    getPane: () => ({ getHeight: () => 300 }),
  } as unknown as ISeriesApi<SeriesType, number>;
  const chart = {
    timeScale: () => ({
      width: () => 800,
      options: () => ({ barSpacing: spacing }),
      logicalToCoordinate: (logical: number) => 50 + logical * spacing,
      coordinateToLogical: (x: number) => (x - 50) / spacing,
      getVisibleLogicalRange: () => ({ from: 0, to: 15 }),
    }),
  } as unknown as IChartApiBase<number>;
  layer.attached({ chart, series, requestUpdate: vi.fn() } as never);
  const surface: DrawingSurface = {
    element: element as unknown as HTMLElement,
    layer: (idx: number) => (idx === 0 ? layer : null),
    layers: () => [layer],
    paneAt: (clientX: number, clientY: number): PaneHit => ({ pane: 0, paneId: "price", x: clientX, y: clientY }),
    local: (_pane: number, clientX: number, clientY: number): PaneHit => ({ pane: 0, paneId: "price", x: clientX, y: clientY }),
    freehandPoint: (_pane: number, x: number, y: number): Point | null => {
      const logical = (x - 50) / spacing;
      const time = timeMap.toTimeClamped(logical);
      const price = 200 - y;
      return time === null ? null : { time: Math.round(time), price };
    },
  };
  const commits: Command[][] = [];
  const selects: (string | null)[] = [];
  const selectManyCalls: { ids: string[]; primary: string | null }[] = [];
  const controller = new DrawingController(surface, {
    commit: async commands => { commits.push(commands as unknown as Command[]); return true; },
    select: id => selects.push(id),
    selectMany: (ids, primary) => selectManyCalls.push({ ids: [...ids], primary }),
    toolDone: vi.fn(),
    open: vi.fn(),
    menu: vi.fn(),
  }, { magnet: "off", weakRange: 30, strongRange: 120, keepDrawing: false });
  layer.show(options.drawings ?? [], null);
  return { element, docTarget, windowTarget, layer, controller, commits, selects, selectManyCalls };
}

const d1 = rect("d1", 0, 2); // x 50..150, y 80..100
const d2 = rect("d2", 4, 6); // x 250..350, y 80..100
const d3 = rect("d3", 8, 10); // x 450..550, y 80..100

describe("Ctrl/Cmd marquee selection", () => {
  it("Ctrl+drag marquee selects intersecting drawings and stops propagation before hit-testing", () => {
    const h = makeHarness({ drawings: [d1, d2, d3, rect("hidden", 0, 2, 120, 100, { visible: false })] });
    const start = h.element.emit("mousedown", { clientX: 40, clientY: 60, ctrlKey: true });
    expect(start.stopPropagation).toHaveBeenCalled();
    expect(start.preventDefault).toHaveBeenCalled();
    expect(h.layer.marqueeRect).toEqual({ x0: 40, y0: 60, x1: 40, y1: 60 });
    expect(h.layer.focus.dragging).toBe(false);
    expect(h.commits).toHaveLength(0);
    h.docTarget.emit("mousemove", { clientX: 200, clientY: 130, ctrlKey: true });
    expect(h.layer.marqueeRect).toEqual({ x0: 40, y0: 60, x1: 200, y1: 130 });
    h.docTarget.emit("mouseup", { clientX: 200, clientY: 130 });
    expect(h.layer.marqueeRect).toBeNull();
    expect(h.layer.focus.selectedIds).toEqual(["d1"]);
    expect(h.layer.focus.selected).toBe("d1");
    expect(h.selects).toEqual(["d1"]);
    expect(h.selectManyCalls).toHaveLength(0);
    expect(h.commits).toHaveLength(0);
    h.controller.dispose();
  });

  it("Cmd/meta+drag starts a marquee on top of a drawing and selects several with the topmost as primary", () => {
    const h = makeHarness({ drawings: [d1, d2, d3] });
    const start = h.element.emit("mousedown", { clientX: 100, clientY: 90, metaKey: true }); // inside d1
    expect(start.stopPropagation).toHaveBeenCalled();
    expect(h.layer.focus.dragging).toBe(false);
    expect(h.layer.previewDrawings).toEqual([]);
    h.docTarget.emit("mousemove", { clientX: 600, clientY: 130, metaKey: true });
    h.docTarget.emit("mouseup", { clientX: 600, clientY: 130 });
    expect(h.commits).toHaveLength(0);
    expect(h.layer.focus.selectedIds).toEqual(["d1", "d2", "d3"]);
    expect(h.layer.focus.selected).toBe("d3");
    expect(h.selectManyCalls).toEqual([{ ids: ["d1", "d2", "d3"], primary: "d3" }]);
    h.controller.dispose();
  });

  it("plain drag and pan stay unchanged: no marquee without Ctrl/Cmd, drawing drag and armed tools still work", () => {
    const h = makeHarness({ drawings: [d1] });
    // Empty drag: LWC keeps the gesture; no marquee, no propagation stop, no selection.
    const blank = h.element.emit("mousedown", { clientX: 700, clientY: 250 });
    expect(blank.stopPropagation).not.toHaveBeenCalled();
    expect(h.layer.marqueeRect).toBeNull();
    h.docTarget.emit("mousemove", { clientX: 720, clientY: 260 });
    h.docTarget.emit("mouseup", { clientX: 720, clientY: 260 });
    expect(h.layer.focus.selectedIds ?? []).toEqual([]);
    expect(h.layer.marqueeRect).toBeNull();
    // A plain drag on a drawing still moves that one drawing.
    h.element.emit("mousedown", { clientX: 100, clientY: 90 });
    h.docTarget.emit("mousemove", { clientX: 150, clientY: 90 });
    h.docTarget.emit("mouseup", { clientX: 150, clientY: 90 });
    expect(h.commits).toHaveLength(1);
    expect(h.commits[0].map(command => command.type)).toEqual(["drawing.update"]);
    // An armed drawing tool keeps Ctrl+drag for placing its drawing, never a marquee.
    h.controller.arm("hline");
    h.element.emit("mousedown", { clientX: 200, clientY: 200, ctrlKey: true });
    expect(h.layer.marqueeRect).toBeNull();
    expect(h.commits).toHaveLength(2);
    expect(h.commits[1][0].type).toBe("drawing.add");
    h.controller.dispose();
  });

  it("selects boundary-touching drawings only and an empty marquee clears the selection", () => {
    const h = makeHarness({ drawings: [d1, rect("hidden", 0, 2, 120, 100, { visible: false })] });
    // Ends exactly on d1's left edge x=50 while overlapping y 80..100: inclusive intersection selects d1.
    h.element.emit("mousedown", { clientX: 20, clientY: 90, ctrlKey: true });
    h.docTarget.emit("mousemove", { clientX: 50, clientY: 110, ctrlKey: true });
    h.docTarget.emit("mouseup", { clientX: 50, clientY: 110 });
    expect(h.layer.focus.selectedIds).toEqual(["d1"]);
    // Stopping one pixel short of the edge selects nothing and clears the selection (the hidden copy is ignored).
    h.selects.length = 0;
    h.element.emit("mousedown", { clientX: 20, clientY: 90, ctrlKey: true });
    h.docTarget.emit("mousemove", { clientX: 49, clientY: 110, ctrlKey: true });
    h.docTarget.emit("mouseup", { clientX: 49, clientY: 110 });
    expect(h.layer.focus.selectedIds).toEqual([]);
    expect(h.layer.focus.selected).toBeNull();
    expect(h.selects).toEqual([null]);
    expect(h.layer.marqueeRect).toBeNull();
    h.controller.dispose();
  });

  it("Esc cancels a marquee without changing the selection and removes the document listeners", () => {
    const h = makeHarness({ drawings: [d1, d2] });
    h.controller.selectMany(["d1", "d2"], "d1");
    h.selects.length = 0;
    h.selectManyCalls.length = 0;
    h.element.emit("mousedown", { clientX: 40, clientY: 60, ctrlKey: true });
    h.docTarget.emit("mousemove", { clientX: 200, clientY: 130, ctrlKey: true });
    expect(h.layer.marqueeRect).toEqual({ x0: 40, y0: 60, x1: 200, y1: 130 });
    h.element.emit("keydown", { key: "Escape" });
    expect(h.layer.marqueeRect).toBeNull();
    expect(h.layer.focus.selectedIds).toEqual(["d1", "d2"]);
    expect(h.selects).toEqual([]);
    expect(h.selectManyCalls).toEqual([]);
    // Listeners are gone: a later move/up changes nothing.
    h.docTarget.emit("mousemove", { clientX: 250, clientY: 130 });
    h.docTarget.emit("mouseup", { clientX: 250, clientY: 130 });
    expect(h.layer.marqueeRect).toBeNull();
    expect(h.layer.focus.selectedIds).toEqual(["d1", "d2"]);
    expect(h.commits).toHaveLength(0);
    h.controller.dispose();
  });

  it("window blur cancels an active marquee and leaves the selection as it was", () => {
    const h = makeHarness({ drawings: [d1, d2] });
    h.controller.selectMany(["d1"], "d1");
    h.element.emit("mousedown", { clientX: 40, clientY: 60, ctrlKey: true });
    h.docTarget.emit("mousemove", { clientX: 360, clientY: 130, ctrlKey: true });
    expect(h.layer.marqueeRect).not.toBeNull();
    h.windowTarget.emit("blur", {});
    expect(h.layer.marqueeRect).toBeNull();
    expect(h.layer.focus.selectedIds).toEqual(["d1"]);
    h.docTarget.emit("mouseup", { clientX: 360, clientY: 130 });
    expect(h.layer.focus.selectedIds).toEqual(["d1"]);
    expect(h.commits).toHaveLength(0);
    h.controller.dispose();
  });
});

describe("batch delete and group drag", () => {
  it("Delete and Backspace remove every selected drawing in one bulk commit while one selected still deletes singly", () => {
    const h = makeHarness({ drawings: [d1, d2] });
    h.element.emit("mousedown", { clientX: 40, clientY: 60, ctrlKey: true });
    h.docTarget.emit("mousemove", { clientX: 360, clientY: 130, ctrlKey: true });
    h.docTarget.emit("mouseup", { clientX: 360, clientY: 130 });
    expect(h.layer.focus.selectedIds).toEqual(["d1", "d2"]);
    h.element.emit("keydown", { key: "Delete" });
    expect(h.commits).toEqual([[{ type: "drawing.bulk", ids: ["d1", "d2"], remove: true }]]);
    expect(h.layer.focus.selectedIds).toEqual([]);
    expect(h.layer.focus.selected).toBeNull();
    expect(h.selects.at(-1)).toBeNull();
    // Backspace behaves the same: one bulk command, one undo.
    h.element.emit("mousedown", { clientX: 40, clientY: 60, ctrlKey: true });
    h.docTarget.emit("mousemove", { clientX: 360, clientY: 130, ctrlKey: true });
    h.docTarget.emit("mouseup", { clientX: 360, clientY: 130 });
    h.element.emit("keydown", { key: "Backspace" });
    expect(h.commits).toHaveLength(2);
    expect(h.commits[1]).toEqual([{ type: "drawing.bulk", ids: ["d1", "d2"], remove: true }]);
    h.controller.dispose();

    const single = makeHarness({ drawings: [d1] });
    single.element.emit("mousedown", { clientX: 40, clientY: 60, ctrlKey: true });
    single.docTarget.emit("mousemove", { clientX: 200, clientY: 130, ctrlKey: true });
    single.docTarget.emit("mouseup", { clientX: 200, clientY: 130 });
    expect(single.layer.focus.selectedIds).toEqual(["d1"]);
    single.element.emit("keydown", { key: "Delete" });
    expect(single.commits).toEqual([[{ type: "drawing.delete", id: "d1" }]]);
    single.controller.dispose();
  });

  it("group drag previews all selected unlocked drawings and commits every drawing.update in one commit", async () => {
    const locked = rect("d3", 8, 10, 120, 100, { locked: true });
    const h = makeHarness({ drawings: [d1, d2, locked] });
    // Marquee all three: d1, d2 and the locked d3.
    h.element.emit("mousedown", { clientX: 40, clientY: 60, ctrlKey: true });
    h.docTarget.emit("mousemove", { clientX: 560, clientY: 130, ctrlKey: true });
    h.docTarget.emit("mouseup", { clientX: 560, clientY: 130 });
    expect(h.layer.focus.selectedIds).toEqual(["d1", "d2", "d3"]);
    expect(h.layer.focus.selected).toBe("d3");
    h.selectManyCalls.length = 0;
    // Press d1 (selected non-primary): promote it to primary and drag the group by +1 bar and +20 price.
    h.element.emit("mousedown", { clientX: 100, clientY: 90 });
    expect(h.layer.focus.selected).toBe("d1");
    expect(h.selectManyCalls).toEqual([{ ids: ["d1", "d2", "d3"], primary: "d1" }]);
    expect(h.layer.focus.dragging).toBe(true);
    h.docTarget.emit("mousemove", { clientX: 150, clientY: 70 });
    const previews = h.layer.previewDrawings;
    expect(previews.map(item => item.id)).toEqual(["d1", "d2"]);
    expect(previews[0].points).toEqual([{ time: at(1), price: 140 }, { time: at(3), price: 120 }]);
    expect(previews[1].points).toEqual([{ time: at(5), price: 140 }, { time: at(7), price: 120 }]);
    // The locked d3 stays where it was and is never previewed as moved.
    expect(h.layer.drawing("d3")?.points).toEqual(locked.points);
    expect(h.commits).toHaveLength(0);
    h.docTarget.emit("mouseup", { clientX: 150, clientY: 70 });
    expect(h.commits).toHaveLength(1);
    expect(h.commits[0]).toEqual([
      { type: "drawing.update", id: "d1", patch: { points: [{ time: at(1), price: 140 }, { time: at(3), price: 120 }] } },
      { type: "drawing.update", id: "d2", patch: { points: [{ time: at(5), price: 140 }, { time: at(7), price: 120 }] } },
    ]);
    await Promise.resolve();
    await Promise.resolve();
    expect(h.layer.previewDrawings).toEqual([]);
    expect(h.layer.previewDrawing).toBeNull();
    expect(h.layer.focus.dragging).toBe(false);
    // Dragging the locked selected drawing still moves the unlocked selected ones; the locked one stays put.
    h.commits.length = 0;
    h.element.emit("mousedown", { clientX: 500, clientY: 90 });
    h.docTarget.emit("mousemove", { clientX: 550, clientY: 90 });
    expect(h.layer.previewDrawings.map(item => item.id)).toEqual(["d1", "d2"]);
    expect(h.layer.previewDrawings[0].points[0].time).toBe(at(1));
    h.docTarget.emit("mouseup", { clientX: 550, clientY: 90 });
    expect(h.commits).toHaveLength(1);
    expect(h.commits[0].map(command => (command as { id: string }).id)).toEqual(["d1", "d2"]);
    await Promise.resolve();
    await Promise.resolve();
    h.controller.dispose();
  });

  it("group drag clamps every selected drawing against the future calendar edge", () => {
    const calendar: FutureBars = { kind: "calendar", open: [1_600_000, 1_660_000], close: [1_660_000, 1_720_000], coveredUntil: 1_800_000 };
    const h = makeHarness({ future: calendar, drawings: [rect("g1", 9, 10), rect("g2", 8, 9)] });
    h.controller.selectMany(["g1", "g2"], "g1");
    h.element.emit("mousedown", { clientX: 525, clientY: 90 });
    // Dragging 3 bars right (+150px): g1 has only 1 bar of future headroom, so both stop after 1 bar.
    h.docTarget.emit("mousemove", { clientX: 675, clientY: 90 });
    const previews = h.layer.previewDrawings;
    expect(previews.map(item => item.id)).toEqual(["g1", "g2"]);
    expect(previews[0].points).toEqual([{ time: 1_600_000, price: 120 }, { time: 1_660_000, price: 100 }]);
    expect(previews[1].points).toEqual([{ time: 1_540_000, price: 120 }, { time: 1_600_000, price: 100 }]);
    h.docTarget.emit("mouseup", { clientX: 675, clientY: 90 });
    expect(h.commits).toHaveLength(1);
    expect(h.commits[0]).toHaveLength(2);
    h.controller.dispose();
  });

  it("group drag keeps horizontal drawings' times locked while shifting their price", () => {
    const hline: Drawing = {
      id: "h1", tool: "hline", paneId: "price", points: [{ time: at(0.25), price: 110 }],
      text: null, style: {}, settings: {}, visibility: {}, locked: false, visible: true,
    };
    const h = makeHarness({ drawings: [hline, d1] });
    h.controller.selectMany(["h1", "d1"], "d1");
    h.element.emit("mousedown", { clientX: 100, clientY: 95 }); // inside d1, away from the hline at y=90
    h.docTarget.emit("mousemove", { clientX: 150, clientY: 105 }); // +1 bar, +10px down
    const byId = new Map(h.layer.previewDrawings.map(item => [item.id, item]));
    expect(byId.get("h1")?.points).toEqual([{ time: at(0.25), price: 100 }]);
    expect(byId.get("d1")?.points).toEqual([{ time: at(1), price: 110 }, { time: at(3), price: 90 }]);
    h.docTarget.emit("mouseup", { clientX: 150, clientY: 105 });
    expect(h.commits).toHaveLength(1);
    expect(h.commits[0].map(command => (command as { id: string }).id)).toEqual(["h1", "d1"]);
    h.controller.dispose();
  });

  it("group drag preserves sub-bar time offsets for freehand strokes", () => {
    const brush = (id: string, points: Point[]): Drawing => ({
      id, tool: "brush", paneId: "price", points, text: null, style: { color: "#3366ff" }, settings: {}, visibility: {}, locked: false, visible: true,
    });
    const b1 = brush("b1", [
      { time: 1_012_000, price: 110 }, { time: 1_024_000, price: 108 }, { time: 1_036_000, price: 106 },
      { time: 1_048_000, price: 104 }, { time: 1_060_000, price: 102 },
    ]); // pixels (60,90) .. (100,98)
    const b2 = brush("b2", [
      { time: 1_072_000, price: 100 }, { time: 1_084_000, price: 98 }, { time: 1_096_000, price: 96 },
      { time: 1_108_000, price: 94 }, { time: 1_120_000, price: 92 },
    ]); // pixels (110,100) .. (150,108)
    const h = makeHarness({ drawings: [b1, b2] });
    h.controller.selectMany(["b1", "b2"], "b1");
    h.element.emit("mousedown", { clientX: 80, clientY: 94 }); // middle of b1's stroke, away from its handles
    h.docTarget.emit("mousemove", { clientX: 105, clientY: 104 }); // +25px (+0.5 bar), +10px down
    const previews = h.layer.previewDrawings;
    expect(previews.map(item => item.id)).toEqual(["b1", "b2"]);
    expect(previews[0].points).toEqual([
      { time: 1_042_000, price: 100 }, { time: 1_054_000, price: 98 }, { time: 1_066_000, price: 96 },
      { time: 1_078_000, price: 94 }, { time: 1_090_000, price: 92 },
    ]);
    expect(previews[1].points).toEqual([
      { time: 1_102_000, price: 90 }, { time: 1_114_000, price: 88 }, { time: 1_126_000, price: 86 },
      { time: 1_138_000, price: 84 }, { time: 1_150_000, price: 82 },
    ]);
    h.docTarget.emit("mouseup", { clientX: 105, clientY: 104 });
    expect(h.commits).toHaveLength(1);
    expect(h.commits[0]).toHaveLength(2);
    expect(h.commits[0].every(command => command.type === "drawing.update")).toBe(true);
    h.controller.dispose();
  });

  it("Esc cancels a group drag without committing and clears all previews", () => {
    const h = makeHarness({ drawings: [d1, d2] });
    h.controller.selectMany(["d1", "d2"], "d1");
    h.element.emit("mousedown", { clientX: 100, clientY: 90 });
    h.docTarget.emit("mousemove", { clientX: 150, clientY: 70 });
    expect(h.layer.previewDrawings).toHaveLength(2);
    h.element.emit("keydown", { key: "Escape" });
    expect(h.layer.previewDrawings).toEqual([]);
    expect(h.layer.previewDrawing).toBeNull();
    expect(h.layer.focus.dragging).toBe(false);
    expect(h.layer.focus.selectedIds).toEqual(["d1", "d2"]);
    expect(h.commits).toHaveLength(0);
    h.docTarget.emit("mouseup", { clientX: 150, clientY: 70 });
    expect(h.commits).toHaveLength(0);
    h.controller.dispose();
  });
});

describe("single-selection regression and selection pruning", () => {
  it("plain click on a selected drawing keeps the selection and promotes it, blank click clears, and single drag is one update", () => {
    const h = makeHarness({ drawings: [d1, d2] });
    h.element.emit("mousedown", { clientX: 40, clientY: 60, ctrlKey: true });
    h.docTarget.emit("mousemove", { clientX: 360, clientY: 130, ctrlKey: true });
    h.docTarget.emit("mouseup", { clientX: 360, clientY: 130 });
    expect(h.layer.focus.selectedIds).toEqual(["d1", "d2"]);
    expect(h.layer.focus.selected).toBe("d2");
    // A press on d1 promotes it to primary while keeping the selection; releasing without moving commits nothing.
    h.element.emit("mousedown", { clientX: 100, clientY: 90 });
    expect(h.layer.focus.selected).toBe("d1");
    expect(h.layer.focus.selectedIds).toEqual(["d1", "d2"]);
    h.docTarget.emit("mouseup", { clientX: 100, clientY: 90 });
    expect(h.commits).toHaveLength(0);
    expect(h.layer.previewDrawings).toEqual([]);
    // A plain click on empty space clears everything.
    h.element.emit("mousedown", { clientX: 700, clientY: 250 });
    h.docTarget.emit("mouseup", { clientX: 700, clientY: 250 });
    expect(h.layer.focus.selectedIds).toEqual([]);
    expect(h.layer.focus.selected).toBeNull();
    expect(h.selects.at(-1)).toBeNull();
    // Pressing one drawing selects just it; dragging it commits one drawing.update, never a bulk command.
    h.element.emit("mousedown", { clientX: 300, clientY: 90 });
    h.docTarget.emit("mousemove", { clientX: 350, clientY: 90 });
    h.docTarget.emit("mouseup", { clientX: 350, clientY: 90 });
    expect(h.layer.focus.selectedIds).toEqual(["d2"]);
    expect(h.commits).toHaveLength(1);
    expect(h.commits[0]).toEqual([{ type: "drawing.update", id: "d2", patch: { points: [{ time: at(5), price: 120 }, { time: at(7), price: 100 }] } }]);
    h.controller.dispose();
  });

  it("selection helpers prune stale ids and keep a surviving primary; store selection APIs sync both fields", () => {
    expect(pruneDrawingSelection("b", ["a", "b", "c"], [{ id: "a" }, { id: "b" }])).toEqual({ selectedDrawing: "b", selectedDrawingIds: ["a", "b"] });
    expect(pruneDrawingSelection("c", ["a", "c"], [{ id: "a" }])).toEqual({ selectedDrawing: "a", selectedDrawingIds: ["a"] });
    expect(pruneDrawingSelection("a", ["a", "b"], [])).toEqual({ selectedDrawing: null, selectedDrawingIds: [] });
    expect(pruneDrawingSelection("a", undefined, [{ id: "a" }])).toEqual({ selectedDrawing: "a", selectedDrawingIds: ["a"] });
    expect(pruneDrawingSelection(null, undefined, [{ id: "a" }])).toEqual({ selectedDrawing: null, selectedDrawingIds: [] });
    // With the previous document, ids missing from both are a pending local add and stay selected.
    expect(pruneDrawingSelection("new", ["a", "new"], [{ id: "a" }], { previousDrawings: [{ id: "a" }] })).toEqual({ selectedDrawing: "new", selectedDrawingIds: ["a", "new"] });
    expect(pruneDrawingSelection("b", ["a", "b"], [{ id: "a" }], { previousDrawings: [{ id: "a" }, { id: "b" }] })).toEqual({ selectedDrawing: "a", selectedDrawingIds: ["a"] });
    expect(selectedDrawingIdsOf({ selectedDrawing: "b", selectedDrawingIds: ["a", "b"] })).toEqual(["a", "b"]);
    expect(selectedDrawingIdsOf({ selectedDrawing: "a" })).toEqual(["a"]);
    expect(selectedDrawingIdsOf(undefined)).toEqual([]);
    try {
      store.setState({ charts: { p1: { selectedDrawing: null, selectedDrawingIds: [] } as unknown as ChartEntry } });
      selectDrawings("p1", ["a", "b", "a"], "a");
      expect(chartEntry("p1").selectedDrawing).toBe("a");
      expect(chartEntry("p1").selectedDrawingIds).toEqual(["a", "b"]);
      selectDrawings("p1", ["a", "b"]);
      expect(chartEntry("p1").selectedDrawing).toBe("b");
      selectDrawing("p1", "a");
      expect(chartEntry("p1").selectedDrawing).toBe("a");
      expect(chartEntry("p1").selectedDrawingIds).toEqual(["a"]);
      selectDrawing("p1", null);
      expect(chartEntry("p1").selectedDrawing).toBeNull();
      expect(chartEntry("p1").selectedDrawingIds).toEqual([]);
    } finally {
      store.setState({ charts: {} });
    }
  });

  it("a newer document prunes selected ids that no longer exist and keeps a surviving primary", async () => {
    const chartState = (revision: number, ids: string[]): ChartState => ({
      chartId: "c1", revision, drawingGroup: "g", canUndo: true, canRedo: false,
      document: { series: { seriesId: "s1" }, drawings: { g: ids.map(id => ({ id })) }, indicators: [] } as unknown as ChartDocument,
    });
    const next = chartState(2, ["a"]);
    const fetch = vi.fn(async () => ({ ok: true, json: async () => next }));
    const ctx = { routes: { fetch } } as unknown as ModuleContext;
    try {
      store.setState({ charts: { c1: { chart: chartState(1, ["a", "b"]), selectedDrawing: "b", selectedDrawingIds: ["a", "b"], indicatorErrors: {} } as unknown as ChartEntry } });
      const ok = await commit(ctx, "c1", [{ type: "drawing.update", id: "a", patch: { locked: true } }]);
      expect(ok).toBe(true);
      expect(chartEntry("c1").chart?.revision).toBe(2);
      expect(chartEntry("c1").selectedDrawing).toBe("a");
      expect(chartEntry("c1").selectedDrawingIds).toEqual(["a"]);
      // A surviving primary stays primary across the next document.
      const keep = chartState(3, ["a"]);
      fetch.mockResolvedValueOnce({ ok: true, json: async () => keep } as never);
      await commit(ctx, "c1", [{ type: "drawing.update", id: "a", patch: { locked: false } }]);
      expect(chartEntry("c1").selectedDrawing).toBe("a");
      expect(chartEntry("c1").selectedDrawingIds).toEqual(["a"]);
      // A drawing selected before its own commit lands is not pruned by an older in-flight response.
      store.setState({ charts: { c1: { chart: chartState(3, ["a"]), selectedDrawing: "pending", selectedDrawingIds: ["a", "pending"], indicatorErrors: {} } as unknown as ChartEntry } });
      const older = chartState(4, ["a"]);
      fetch.mockResolvedValueOnce({ ok: true, json: async () => older } as never);
      await commit(ctx, "c1", [{ type: "drawing.update", id: "a", patch: { locked: true } }]);
      expect(chartEntry("c1").selectedDrawing).toBe("pending");
      expect(chartEntry("c1").selectedDrawingIds).toEqual(["a", "pending"]);
    } finally {
      store.setState({ charts: {} });
    }
  });
});
