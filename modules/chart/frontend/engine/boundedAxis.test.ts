import { afterEach, describe, expect, it, vi } from "vitest";
import { ChartView } from "./ChartView";
import { ChartNavigationController } from "./chartViewNavigation";
import { clampToAxis, logicalOfRow, rowOfLogical } from "./chartViewScale";
import { TimeMap } from "./timeMap";

/* WS-31a: every global-row <-> engine-logical conversion, exercised where the runtime cannot reach it yet. The bounded
   axis lands later (WS-31a stage 2); until then ChartView.originRow is 0, so these tests drive the conversion helpers and
   the navigation controller directly with an origin of 1,000 rows — the axis head sitting 1,000 bars into the history. */

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("origin conversion helpers", () => {
  it("maps global rows to logical indexes and back", () => {
    expect(logicalOfRow(1100, 1000)).toBe(100);
    expect(rowOfLogical(100, 1000)).toBe(1100);
    expect(rowOfLogical(logicalOfRow(7, 5), 5)).toBe(7);
    expect(logicalOfRow(0, 0)).toBe(0);
    // The runway: a logical index before the axis head maps to a row before it (only meaningful at the true head).
    expect(rowOfLogical(-30, 0)).toBe(-30);
  });

  it("clamps a row to the rows the axis carries", () => {
    expect(clampToAxis(900, 1000, 1500)).toBe(1000);
    expect(clampToAxis(1600, 1000, 1500)).toBe(1500);
    expect(clampToAxis(1200, 1000, 1500)).toBe(1200);
    // Exclusive end: the last row of the axis clamps to axisEnd - 1 only when the caller asks for it.
    expect(clampToAxis(1500, 1000, 1500)).toBe(1500);
  });
});

describe("ChartView row accessors away from the history head", () => {
  type Accessors = {
    toLogical(row: number): number;
    toRow(logical: number): number;
    xAtRow(row: number): number | null;
    rowAtX(x: number): number | null;
    clampToAxis(row: number): number;
    originRow: number;
    applied: number;
  };
  const proto = ChartView.prototype as unknown as Accessors;
  // Row 1,000 is logical 0; 10 px per logical index.
  // The accessors call each other and the `axisEnd` getter, so the stand-in must inherit the prototype, not copy methods.
  const ctx = Object.assign(Object.create(ChartView.prototype) as Accessors, {
    originRow: 1000,
    axisEnd: 5000,
    applied: 5000,
    chart: { timeScale: () => ({ logicalToCoordinate: (logical: number) => logical * 10, coordinateToLogical: (x: number) => x / 10 }) },
  });

  it("converts rows to logical indexes and back through the origin", () => {
    expect(proto.toLogical.call(ctx, 1100)).toBe(100);
    expect(proto.toRow.call(ctx, 100)).toBe(1100);
  });

  it("projects a row to x and an x back to the nearest row", () => {
    expect(proto.xAtRow.call(ctx, 1100)).toBe(1000);
    expect(proto.rowAtX.call(ctx, 1000)).toBe(1100);
    expect(proto.rowAtX.call(ctx, 1004)).toBe(1100);
    expect(proto.rowAtX.call(ctx, 1006)).toBe(1101);
  });

  it("clamps a row to the axis the chart carries", () => {
    expect(proto.clampToAxis.call(ctx, 900)).toBe(1000);
    expect(proto.clampToAxis.call(ctx, 1200)).toBe(1200);
    expect(proto.clampToAxis.call(ctx, 5001)).toBe(5000);
  });
});

describe("navigation away from the history head", () => {
  const STEP = 60_000, START = 1_000_000, ROWS = 5000;

  function harness() {
    const bars = {
      time: Array.from({ length: ROWS }, (_, index) => START + index * STEP),
      closeTime: Array.from({ length: ROWS }, (_, index) => START + (index + 1) * STEP),
      open: Array(ROWS).fill(10), high: Array(ROWS).fill(12), low: Array(ROWS).fill(9),
      close: Array(ROWS).fill(11), volume: Array(ROWS).fill(1),
    };
    const state = { origin: 1000, range: { from: 100, to: 300 } as { from: number; to: number } };
    const rangeCbs: ((range: { from: number; to: number } | null) => void)[] = [];
    const timeScale = {
      getVisibleLogicalRange: () => state.range,
      setVisibleLogicalRange: (next: { from: number; to: number }) => {
        state.range = next;
        for (const cb of rangeCbs) cb(state.range);
      },
      subscribeVisibleLogicalRangeChange: (cb: (range: { from: number; to: number } | null) => void) => rangeCbs.push(cb),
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
    const element = {
      addEventListener: () => undefined, removeEventListener: () => undefined, clientWidth: 800,
    } as unknown as HTMLElement;
    const timeMap = new TimeMap(bars, { kind: "continuous", step: STEP });
    const nav = new ChartNavigationController({
      element, chart: chart as never, getMain: () => ({} as never), getBars: () => bars,
      getTimeMap: () => timeMap, getType: () => "candles", getBox: () => null,
      getApplied: () => bars.time.length, getOrigin: () => state.origin,
      getPricePaneHeight: () => 200, setAutoScale: () => undefined,
    });
    return { nav, state, bars, rangeCbs };
  }

  /** Rows older than everything the bars hold, inserted at index 0 in place (a stream prepend). */
  function prependRows(bars: ReturnType<typeof harness>["bars"], count: number): void {
    const earliest = bars.time[0];
    const times = Array.from({ length: count }, (_, index) => earliest - (count - index) * STEP);
    bars.time.unshift(...times);
    bars.closeTime.unshift(...times.map(time => time + STEP));
    for (const column of [bars.open, bars.high, bars.low, bars.close, bars.volume]) column.unshift(...Array(count).fill(column[0]));
  }

  /** Fire a range change through the controller the way Lightweight Charts does after a pan. */
  function pan(cbs: ((range: { from: number; to: number } | null) => void)[], range: { from: number; to: number }): void {
    for (const cb of cbs) cb(range);
  }

  it("reports the visible bars as global rows", () => {
    const { nav, state } = harness();
    // Logical 100..300 is rows 1,100..1,300 on an axis whose logical 0 is row 1,000.
    expect(nav.visibleBars()).toEqual({ from: 1100, to: 1300, following: false, rightMargin: 0 });
    state.range = { from: 3900, to: 4100 };
    expect(nav.visibleBars()).toEqual({ from: 4900, to: 4999, following: true, rightMargin: 101 });
    nav.dispose();
  });

  it("counts following and away-from-latest from the newest row", () => {
    const { nav, state } = harness();
    expect(nav.isFollowing()).toBe(false);
    expect(nav.isAwayFromLatest()).toBe(true);
    // Newest row 4,999 is logical 3,999.
    state.range = { from: 3899, to: 3999 };
    expect(nav.isFollowing()).toBe(true);
    expect(nav.isAwayFromLatest()).toBe(false);
    state.range = { from: 3800, to: 3997 };
    expect(nav.isAwayFromLatest()).toBe(true);
    nav.dispose();
  });

  it("keeps the slot through a prepend once the origin moves with it", () => {
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    const { nav, state, bars } = harness();
    const keep = nav.keptWindow();
    expect(keep).not.toBeNull();
    // A row offset from the anchor bar (row 0 here), never a logical index.
    expect(keep!.slotOffset).toBe(1100);
    expect(keep!.right).toBe(ROWS - 1 - 1300);
    expect(keep!.from).toBe(bars.time[1100]);
    // 500 older rows arrive at row 0 and the origin takes the same 500 rows: every surviving bar keeps its row, and the
    // view keeps the rows it shows — the same logical range, with no remap measurement anywhere.
    prependRows(bars, 500);
    state.origin = 1500;
    expect(nav.restoredFrom(keep!)).toBe(1600);
    nav.restoreWindow(keep!);
    expect(state.range).toEqual({ from: 100, to: 300 });
    nav.dispose();
  });

  it("places times from the time map as logical ranges", () => {
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    const { nav, state, bars } = harness();
    nav.showTimes(bars.time[1100], bars.time[1300]);
    // The two-bar right padding is on-screen (logical) space, not rows: 300 + 2.
    expect(state.range).toEqual({ from: 100, to: 302 });
    // A range already exactly on the target is left alone (no echo); start away from it.
    state.range = { from: 0, to: 100 };
    nav.syncDateRange(bars.time[1100], bars.time[1300]);
    expect(state.range).toEqual({ from: 100, to: 300 });
    state.range = { from: 100, to: 300 };
    expect(nav.centerOn(bars.time[1100])).toBe(true);
    expect(state.range).toEqual({ from: 0, to: 200 });
    // The centring clamp is a row clamp: near the head it stops at row 0, not at logical 0.
    state.range = { from: 100, to: 300 };
    expect(nav.centerOn(bars.time[10])).toBe(true);
    expect(state.range).toEqual({ from: -1000, to: -800 });
    nav.dispose();
  });

  it("clamps at the left runway only at the true head of the history", () => {
    const { nav, state, rangeCbs } = harness();
    const seen: { from: number; to: number }[] = [];
    nav.onVisibleRange(range => { if (range) seen.push(range); });
    // Away from the head there is no before-the-first-bar blank: the axis lead is the only one, and the axis refresh owns it.
    pan(rangeCbs, { from: -5000, to: -4800 });
    expect(seen[seen.length - 1]).toEqual({ from: -5000, to: -4800 });
    expect(state.range).toEqual({ from: 100, to: 300 });
    // At the head (origin 0) the wall still holds, width kept.
    state.origin = 0;
    pan(rangeCbs, { from: -5000, to: -4800 });
    expect(seen[seen.length - 1]).toEqual({ from: -199, to: 1 });
    expect(state.range).toEqual({ from: -199, to: 1 });
    nav.dispose();
  });

  it("clamps visible bars at the first and last rows", () => {
    const { nav, state } = harness();
    state.origin = 0;
    state.range = { from: -100, to: 50 };
    expect(nav.visibleBars()).toEqual({ from: 0, to: 50, following: false, rightMargin: 0 });
    state.range = { from: 4990, to: 5050 };
    expect(nav.visibleBars()).toEqual({ from: 4990, to: 4999, following: true, rightMargin: 51 });
    nav.dispose();
  });
});
