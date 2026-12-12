import { describe, expect, it, vi } from "vitest";
import { HistoryStartPrimitive, historyStartPillLeft } from "./historyStartPrimitive";
import type { Bars } from "./bars";
import type { ChartColors } from "./theme";

const COLORS: ChartColors = {
  background: "#101010", text: "#dddddd", textStrong: "#ffffff", textMuted: "#888888", grid: "#111111", separator: "#222222",
  crosshair: "#333333", crosshairLabel: "#444444", up: "#26a69a", down: "#ef5350", borderUp: "#26a69a", borderDown: "#ef5350",
  wickUp: "#26a69a", wickDown: "#ef5350", vertGrid: "#111111", horzGrid: "#111111", accent: "#f90",
  tooltipFill: "#111111", clear: "transparent", handleFill: "#000000", series: ["#f90"], font: "sans-serif", fontSize: 12,
};

const BARS: Bars = {
  time: [1_000, 2_000, 3_000], closeTime: [2_000, 3_000, 4_000],
  open: [10, 11, 12], high: [12, 13, 14], low: [9, 10, 11], close: [11, 12, 13], volume: [1, 2, 3],
};

function fakeContext(textWidth = (text: string) => text.length * 6) {
  const ops: { op: string; args: unknown[] }[] = [];
  const ctx = {
    fillStyle: "", strokeStyle: "", lineWidth: 1, font: "", textAlign: "", textBaseline: "",
    save: () => ops.push({ op: "save", args: [] }),
    restore: () => ops.push({ op: "restore", args: [] }),
    beginPath: () => ops.push({ op: "beginPath", args: [] }),
    rect: (...args: number[]) => ops.push({ op: "rect", args }),
    clip: () => ops.push({ op: "clip", args: [] }),
    moveTo: (...args: number[]) => ops.push({ op: "moveTo", args }),
    lineTo: (...args: number[]) => ops.push({ op: "lineTo", args }),
    stroke: () => ops.push({ op: "stroke", args: [ctx.strokeStyle] }),
    fill: () => ops.push({ op: "fill", args: [ctx.fillStyle] }),
    setLineDash: (dash: number[]) => ops.push({ op: "setLineDash", args: [dash] }),
    roundRect: (...args: number[]) => ops.push({ op: "roundRect", args }),
    fillText: (text: string, x: number, y: number) => ops.push({ op: "fillText", args: [text, x, y] }),
    measureText: (text: string) => ({ width: textWidth(text) }),
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, ops };
}

function target(ctx: CanvasRenderingContext2D, width = 400, height = 200) {
  return {
    useMediaCoordinateSpace: (fn: (scope: { context: CanvasRenderingContext2D; mediaSize: { width: number; height: number } }) => void) =>
      fn({ context: ctx, mediaSize: { width, height } }),
  };
}

function drawAt(x: number | null, options: { visible?: boolean; bars?: Bars; label?: string; width?: number; height?: number } = {}) {
  const { ctx, ops } = fakeContext();
  const primitive = new HistoryStartPrimitive({
    bars: () => options.bars ?? BARS,
    colors: () => COLORS,
    label: () => options.label ?? "No earlier K-lines",
  });
  primitive.attached({ chart: { timeScale: () => ({ timeToCoordinate: () => x }) }, requestUpdate: () => undefined } as never);
  if (options.visible !== false) primitive.setVisible(true);
  const renderer = primitive.paneViews()[0].renderer();
  renderer.draw(target(ctx, options.width, options.height) as never);
  return ops;
}

describe("start-of-history edge", () => {
  it("dashes the line down from the first bar, stopping above the pill", () => {
    const ops = drawAt(50);
    const dash = ops.find(op => op.op === "setLineDash");
    expect(dash?.args[0]).toEqual([5, 4]);
    const move = ops.find(op => op.op === "moveTo");
    const line = ops.find(op => op.op === "lineTo");
    expect(move?.args).toEqual([50.5, 0]);
    expect(line?.args).toEqual([50.5, 200 - 20 - 8 - 3]);
    // The dash pattern is cleared before the pill is drawn.
    expect(ops.filter(op => op.op === "setLineDash").map(op => op.args[0])).toEqual([[5, 4], []]);
  });

  it("draws the pill in the event-badge language, with the label and a left arrow", () => {
    const ops = drawAt(50);
    const pill = ops.find(op => op.op === "roundRect");
    expect(pill?.args).toEqual([4, 172, 18 + 9 + "No earlier K-lines".length * 6, 20, 10]);
    const label = ops.find(op => op.op === "fillText");
    expect(label?.args).toEqual(["No earlier K-lines", 4 + 18, 182.5]);
    expect(ops.some(op => op.op === "fill")).toBe(true);
    expect(ops.filter(op => op.op === "stroke").length).toBe(3); // line, pill border, arrow
  });

  it("keeps the pill inside the pane when the first bar is at an edge", () => {
    expect(historyStartPillLeft(50, 140, 400)).toBe(4);
    expect(historyStartPillLeft(200, 140, 400)).toBe(130);
    expect(historyStartPillLeft(395, 140, 400)).toBe(256);
    expect(historyStartPillLeft(10, 600, 400)).toBe(4);
  });

  it("does not draw when hidden, off-screen, empty, or before bars are loaded", () => {
    expect(drawAt(50, { visible: false })).toEqual([]);
    expect(drawAt(50, { bars: { ...BARS, time: [] } })).toEqual([]);
    expect(drawAt(-1)).toEqual([]);
    expect(drawAt(401)).toEqual([]);
    expect(drawAt(50, { label: "" })).toEqual([]);
    expect(drawAt(null)).toEqual([]);
  });

  it("asks for a repaint only when visibility changes, and stops drawing once detached", () => {
    const requestUpdate = vi.fn();
    const { ctx, ops } = fakeContext();
    const primitive = new HistoryStartPrimitive({ bars: () => BARS, colors: () => COLORS, label: () => "No earlier K-lines" });
    primitive.attached({ chart: { timeScale: () => ({ timeToCoordinate: () => 50 }) }, requestUpdate } as never);
    primitive.setVisible(true);
    primitive.setVisible(true);
    expect(requestUpdate).toHaveBeenCalledTimes(1);
    primitive.setVisible(false);
    expect(requestUpdate).toHaveBeenCalledTimes(2);
    // Enough for the engine to ask for another frame; detached, nothing may paint.
    primitive.paneViews()[0].renderer().draw(target(ctx) as never);
    expect(ops).toEqual([]);
  });

  it("clamps an over-long label to the pane width", () => {
    const ops = drawAt(200, { label: "x".repeat(200) });
    const pill = ops.find(op => op.op === "roundRect");
    expect(pill?.args[0]).toBe(4);
    expect(pill?.args[2]).toBe(392);
  });
});
