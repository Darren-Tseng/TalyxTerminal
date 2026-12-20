import { afterEach, describe, expect, it, vi } from "vitest";
import {
  crossMenuItem,
  cursorModeMenuItem,
  eraserEscapeDisarms,
  eraserMenuItem,
  highlighterMenuItem,
  longPressMenuItem,
} from "./cursorMenu";
import {
  LONG_PRESS_MOVE_PX,
  LONG_PRESS_MS,
  LongPressTracker,
  VALUE_TOOLTIP_SIZE,
  valueTooltipContent,
  valueTooltipPlacement,
} from "./longPress";
import type { Bars } from "../engine/bars";

afterEach(() => {
  vi.useRealTimers();
});

describe("cursor menu selection helpers", () => {
  it("maps each flyout item to the PanelUi and display changes it makes", () => {
    expect(cursorModeMenuItem("dot")).toEqual({ ui: { tool: null, eraser: false }, display: { cursorMode: "dot" } });
    expect(cursorModeMenuItem("arrow")).toEqual({ ui: { tool: null, eraser: false }, display: { cursorMode: "arrow" } });
    expect(highlighterMenuItem()).toEqual({ ui: { tool: "highlighter", eraser: false } });
    expect(highlighterMenuItem().ui.tool).toBe("highlighter");
    expect(eraserMenuItem()).toEqual({ ui: { tool: null, eraser: true } });
    expect(crossMenuItem()).toEqual({ ui: { tool: null, eraser: false } });
    expect(longPressMenuItem(true)).toEqual({ display: { longPressTooltip: true } });
    expect(longPressMenuItem(false)).toEqual({ display: { longPressTooltip: false } });
  });

  it("disarms the eraser on Esc unless an editing target, input, menu or dialog owns the key", () => {
    const editing = { closest: (selector: string) => (selector.includes("input") ? {} : null) } as unknown as EventTarget;
    const chart = { closest: () => null } as unknown as EventTarget;
    expect(eraserEscapeDisarms({ key: "Escape", target: chart }, { eraser: true })).toBe(true);
    expect(eraserEscapeDisarms({ key: "Escape", target: null }, { eraser: true })).toBe(true);
    expect(eraserEscapeDisarms({ key: "Escape", target: editing }, { eraser: true })).toBe(false);
    expect(eraserEscapeDisarms({ key: "Escape", target: chart }, { eraser: false })).toBe(false);
    expect(eraserEscapeDisarms({ key: "Enter", target: chart }, { eraser: true })).toBe(false);
  });
});

describe("long-press value tooltip timer", () => {
  function makeTracker(enabled = true) {
    vi.useFakeTimers();
    const shown: [number, number][] = [];
    let hidden = 0;
    let isEnabled = enabled;
    const tracker = new LongPressTracker({
      enabled: () => isEnabled,
      show: (x, y) => shown.push([x, y]),
      hide: () => { hidden += 1; },
    });
    return { tracker, shown, get hidden() { return hidden; }, setEnabled(on: boolean) { isEnabled = on; } };
  }

  it("shows only after the full delay, and hides on release", () => {
    const h = makeTracker();
    h.tracker.press(100, 120, 1);
    vi.advanceTimersByTime(LONG_PRESS_MS - 1);
    expect(h.shown).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(h.shown).toEqual([[100, 120]]);
    expect(h.tracker.tooltipShown).toBe(true);
    h.tracker.release(1);
    expect(h.hidden).toBe(1);
    expect(h.tracker.tooltipShown).toBe(false);
  });

  it("does nothing when disabled (tooltip switch off, tool/eraser/marquee active)", () => {
    const h = makeTracker(false);
    h.tracker.press(10, 20);
    vi.advanceTimersByTime(LONG_PRESS_MS * 2);
    expect(h.shown).toEqual([]);
    expect(h.tracker.active).toBe(false);
  });

  it("re-checks the enabled state when the timer fires", () => {
    const h = makeTracker(true);
    h.tracker.press(10, 20);
    h.setEnabled(false);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(h.shown).toEqual([]);
  });

  it("cancels on movement beyond the threshold before or after showing, but tolerates a small jitter", () => {
    const h = makeTracker();
    h.tracker.press(100, 100, 1);
    h.tracker.move(100 + LONG_PRESS_MOVE_PX - 0.5, 100 + 1, 1);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(h.shown).toEqual([[100, 100]]);
    h.tracker.move(100 + LONG_PRESS_MOVE_PX + 1, 100, 1);
    expect(h.hidden).toBe(1);
    expect(h.tracker.tooltipShown).toBe(false);

    h.tracker.press(50, 50, 1);
    h.tracker.move(60, 50, 1);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(h.shown).toHaveLength(1);
  });

  it("ignores other pointers' moves/releases and cancels cleanly", () => {
    const h = makeTracker();
    h.tracker.press(100, 100, 1);
    h.tracker.move(500, 500, 2);
    h.tracker.release(2);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(h.shown).toEqual([[100, 100]]);
    h.tracker.release(2);
    expect(h.hidden).toBe(0);
    h.tracker.cancel();
    expect(h.hidden).toBe(1);
  });
});

const BARS: Pick<Bars, "time" | "open" | "high" | "low" | "close" | "volume"> = {
  time: [1_000, 2_000, 3_000, 4_000],
  open: [90, 100, 105, 105],
  high: [95, 110, 108, 107],
  low: [85, 90, 95, 99],
  close: [100, 105, 100, 105],
  volume: [1000, 1234, null, 0],
};
const stamp = (time: number) => `t:${time}`;

describe("long-press value tooltip content and placement", () => {
  it("formats the bar under the pointer: time, OHLC, change/percent, volume", () => {
    expect(valueTooltipContent(BARS, 1, 2, stamp)).toEqual({
      timeText: "t:2000",
      open: "100.00", high: "110.00", low: "90.00", close: "105.00",
      change: "+5.00", changePercent: "+5.00%", changeDirection: "up", volume: "1.23K",
    });
    expect(valueTooltipContent(BARS, 2, 2, stamp)).toMatchObject({
      change: "-5.00", changePercent: "-4.76%", changeDirection: "down", volume: null,
    });
    expect(valueTooltipContent(BARS, 3, 2, stamp)).toMatchObject({
      change: "+5.00", changePercent: "+5.00%", changeDirection: "up", volume: "0",
    });
  });

  it("has no change on the first bar and no percentage when the previous close is zero", () => {
    expect(valueTooltipContent(BARS, 0, 2, stamp)).toMatchObject({ change: "—", changePercent: null, changeDirection: null });
    const zeroPrevious = { ...BARS, close: [0, 5, 5, 5] };
    expect(valueTooltipContent(zeroPrevious, 1, 2, stamp)).toMatchObject({ change: "+5.00", changePercent: null, changeDirection: "up" });
  });

  it("returns null for rows that are not real bars", () => {
    expect(valueTooltipContent(BARS, -1, 2, stamp)).toBeNull();
    expect(valueTooltipContent(BARS, 4, 2, stamp)).toBeNull();
    expect(valueTooltipContent(BARS, 1.5, 2, stamp)).toBeNull();
    expect(valueTooltipContent({ ...BARS, close: [100, Number.NaN, 100, 100] }, 1, 2, stamp)).toBeNull();
  });

  it("places the card beside the pointer, flipping and clamping inside the cell", () => {
    const size = VALUE_TOOLTIP_SIZE;
    expect(valueTooltipPlacement({ x: 100, y: 100 }, { width: 600, height: 400 })).toEqual({ left: 114, top: 114 });
    // Near the right/bottom edges it flips to the left/above.
    expect(valueTooltipPlacement({ x: 580, y: 380 }, { width: 600, height: 400 })).toEqual({
      left: 580 - 14 - size.width, top: 380 - 14 - size.height,
    });
    // A tiny cell clamps to the padding origin.
    expect(valueTooltipPlacement({ x: 10, y: 10 }, { width: 150, height: 120 })).toEqual({ left: 8, top: 8 });
  });
});
