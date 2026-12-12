/* A new window of bars leaves no indicator row lined up with the old one (the walkthrough's crash on backfill and on a
   symbol switch read old rows at new bar positions). */
import { describe, expect, it } from "vitest";
import { ChartFeed, MAX_BARS } from "./feed";
import { createPendingFeedBatch, recordFeedEvent } from "./chart/bindingStream";
import type { ChartItem } from "./wire";

type BarsItem = Extract<ChartItem, { type: "bars" }>;
type IndicatorItem = Extract<ChartItem, { type: "indicator" }>;
type ComparisonItem = Extract<ChartItem, { type: "comparison" }>;

const bars = (times: number[]) => ({ type: "bars" as const, op: "replace" as const, replay: false, priceFormat: { precision: 2, minMove: 0.01 },
  time: times, closeTime: times.map(time => time + 60_000), open: times.map(() => 1), high: times.map(() => 2), low: times.map(() => 0.5), close: times.map(() => 1.5), volume: times.map(() => 10) });

/** A bars page whose columns name their row by its time in minutes, so a shift or a drop shows in the columns too. */
const page = (op: BarsItem["op"], times: number[], extra: Partial<BarsItem> = {}): BarsItem => ({
  type: "bars", op, replay: false,
  time: times,
  closeTime: times.map(time => time + 60_000),
  open: times.map(time => time / 60_000),
  high: times.map(time => time / 60_000 + 10),
  low: times.map(time => time / 60_000 - 10),
  close: times.map(time => time / 60_000 + 1),
  volume: times.map(time => time / 60_000 * 10),
  ...extra,
});

const plot = (time: number[], values: (number | null)[], extra: Partial<IndicatorItem> = {}): IndicatorItem => ({
  type: "indicator", instanceId: "rsi", op: "replace", replay: false,
  time, values: { p: values }, colors: { p: time.map(() => "red") }, ...extra,
});

const compare = (time: number[], value: (number | null)[], extra: Partial<ComparisonItem> = {}): ComparisonItem => ({
  type: "comparison", comparisonId: "cmp", op: "replace", time, value, priceFormat: { precision: 2, minMove: 0.01 }, ...extra,
});

describe("ChartFeed", () => {
  it("places a research window only after its last chunk brings the fourth candle", () => {
    const feed = new ChartFeed(), complete: boolean[] = [];
    feed.listen(event => { if (event.kind === "bars" && event.replace) complete.push(feed.completeWindow); });
    feed.takeBars({ ...bars([0, 60_000]), windowRows: 4 });
    feed.takeBars({ ...bars([120_000]), op: "append" });
    feed.takeBars({ ...bars([180_000]), op: "append" });
    expect(complete).toEqual([false, true]);
    expect(feed.bars.time).toEqual([0, 60_000, 120_000, 180_000]);
  });
  it("moves indicator rows in place to their bars in a new window, and fills the same object on the indicator's replace", () => {
    const feed = new ChartFeed();
    feed.takeBars(bars([60_000, 120_000]));
    feed.takeIndicator({ type: "indicator", instanceId: "rsi", op: "replace", replay: false, meta: [{ id: "p", kind: "plot" }], time: [60_000, 120_000], values: { p: [40, 50] }, colors: { p: ["red", "blue"] } });
    const held = feed.indicators.get("rsi")!;
    feed.takeBars(bars([0, 60_000, 120_000]));
    expect(held.values.p).toEqual([undefined, 40, 50]);
    expect(held.colors.p).toEqual([undefined, "red", "blue"]);
    expect(held.meta).toEqual([{ id: "p", kind: "plot" }]);
    feed.takeBars(bars([0, 30_000, 120_000]));  // a bar the new window lacks takes its row along
    expect(held.values.p).toEqual([undefined, undefined, 50]);
    feed.takeIndicator({ type: "indicator", instanceId: "rsi", op: "replace", replay: false, time: [0, 60_000, 120_000], values: { p: [30, 40, 50] }, colors: {} });
    expect(feed.indicators.get("rsi")).toBe(held);
    expect(held.values.p).toEqual([30, 40, 50]);
  });

  it("folds an indicator's drawing changes into its drawings: changed in place, new on top, gone removed", () => {
    const feed = new ChartFeed();
    feed.takeBars(bars([60_000, 120_000]));
    const box = (id: number, top: number) => ({ id, top }) as never;
    const none = { lines: [], labels: [], polylines: [], linefills: [], tables: [] };
    feed.takeIndicator({ type: "indicator", instanceId: "svp", op: "replace", replay: false, meta: [], time: [60_000], values: {}, colors: {}, drawings: { ...none, boxes: [box(1, 5), box(2, 6), box(3, 7)] } });
    const events: unknown[] = [];
    feed.listen(event => events.push(event));
    feed.takeIndicator({ type: "indicator", instanceId: "svp", op: "update", replay: false, time: [120_000], values: {}, colors: {}, drawingChanges: { boxes: { set: [box(2, 9), box(4, 8)], drop: [1] } } });
    expect(feed.indicators.get("svp")!.drawings).toEqual({ ...none, boxes: [box(2, 9), box(3, 7), box(4, 8)] });
    expect(events).toEqual([{ kind: "indicator", id: "svp", rebuild: false, drawings: true, from: 1 }]);
  });

  it("drops everything of the old series on reset", () => {
    const feed = new ChartFeed();
    feed.takeBars(bars([60_000]));
    feed.takeIndicator({ type: "indicator", instanceId: "bb", op: "replace", replay: false, meta: [], time: [60_000], values: { u: [3] }, colors: {} });
    const events: unknown[] = [];
    feed.listen(event => events.push(event));
    feed.reset(7);
    expect([feed.bars.time.length, feed.loaded, feed.indicators.get("bb")!.values]).toEqual([0, false, {}]);
    expect(events).toEqual([{ kind: "bars", replace: true }]);
  });

  it("holds the stream's items as the old series' until the stream sends the document that brought the new one", () => {
    const feed = new ChartFeed();
    feed.streamReached(4);
    feed.reset(6);
    expect(feed.current).toBe(false);
    feed.streamReached(5);
    expect(feed.current).toBe(false);
    feed.streamReached(6);
    expect(feed.current).toBe(true);
  });

  it("ignores forming updates and non-replace bar deltas before the window replace arrives", () => {
    const feed = new ChartFeed();
    const events: unknown[] = [];
    feed.listen(event => events.push(event));
    feed.takeUpdate({ type: "update", bar: { time: 60_000, closeTime: 120_000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 } });
    feed.takeBars({ ...bars([60_000]), op: "append" });
    expect(feed.loaded).toBe(false);
    expect(feed.bars.time).toEqual([]);
    expect(events).toEqual([]);

    feed.takeBars(bars([60_000]));
    feed.reset(2);
    events.length = 0;
    feed.takeUpdate({ type: "update", bar: { time: 120_000, closeTime: 180_000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 } });
    expect(feed.loaded).toBe(false);
    expect(feed.bars.time).toEqual([]);
    expect(events).toEqual([]);
  });

  it("trims beyond the resident budget while preserving Pine drawings with barIndexOffset", () => {
    const feed = new ChartFeed();
    const events: string[] = [];
    feed.listen(ev => events.push(`${ev.kind}:${"replace" in ev ? ev.replace : ""}`));
    const n = MAX_BARS;
    const arr = Array.from({ length: n }, (_, i) => i * 60_000);
    feed.takeBars({
      type: "bars", op: "replace", replay: false,
      time: [...arr], closeTime: [...arr], open: [...arr], high: [...arr], low: [...arr], close: [...arr], volume: [...arr],
    });
    const baseLine = { id: 1, x1: n - 2, y1: 10, x2: n - 1, y2: 12, xloc: "bar_index", extend: "none", color: "#00FF00FF", style: "solid", width: 1 };
    feed.takeIndicator({
      type: "indicator", instanceId: "draw1", op: "replace", replay: false, meta: [],
      time: [...arr], values: {}, colors: {}, barIndexOffset: 0,
      drawings: { lines: [baseLine], labels: [], boxes: [], polylines: [], linefills: [], tables: [] },
    });
    feed.takeBars({
      type: "bars", op: "append", replay: false,
      time: [n * 60_000, (n + 1) * 60_000], closeTime: [0, 0], open: [1, 2], high: [1, 2], low: [1, 2], close: [1, 2], volume: [1, 2],
    });
    expect(feed.bars.time.length).toBe(MAX_BARS);
    expect(feed.hasMoreBefore).toBe(true);  // dropped rows stay reachable by extending back
    expect(feed.limitReached).toBe(false);  // the budget slides, it is not a history limit
    expect(feed.bars.time[0]).toBe(2 * 60_000);
    expect(events.at(-1)).toBe("bars:false");  // a front drop is a shift now, not a whole-window rebuild

    const drawData = feed.indicators.get("draw1")!;
    expect(drawData.drawings).not.toBeNull();
    expect(drawData.barIndexOffset).toBe(2);
    const addedLine = { ...baseLine, id: 2, x1: n, x2: n + 1 };
    feed.takeIndicator({
      type: "indicator", instanceId: "draw1", op: "append", replay: false,
      time: [n * 60_000, (n + 1) * 60_000], values: {}, colors: {}, barIndexOffset: 2,
      drawingChanges: { lines: { set: [addedLine], drop: [] } },
    });
    expect(drawData.drawings?.lines.map(l => l.id)).toEqual([1, 2]);
    expect(drawData.barIndexOffset).toBe(2);

    feed.takeIndicator({
      type: "indicator", instanceId: "draw2", op: "replace", replay: false, meta: [],
      time: [...feed.bars.time], values: {}, colors: {}, barIndexOffset: 7,
      drawings: { lines: [addedLine], labels: [], boxes: [], polylines: [], linefills: [], tables: [] },
    });
    expect(feed.indicators.get("draw2")!.barIndexOffset).toBe(7);
  });

  it("separates forming bar from closed appends so 1m ticks never throw out-of-order", () => {
    const feed = new ChartFeed();
    const events: { kind: string; replace?: boolean }[] = [];
    feed.listen(event => events.push({ kind: event.kind, replace: "replace" in event ? event.replace : undefined }));
    const t0 = 1_700_000_000_000;
    const t1 = t0 + 60_000;
    const t2 = t0 + 120_000;

    feed.takeBars({
      type: "bars", op: "replace", replay: false,
      time: [t0], closeTime: [t1], open: [100], high: [101], low: [99], close: [100.5], volume: [10],
      priceFormat: { precision: 2, minMove: 0.01 },
    });
    feed.takeUpdate({
      type: "update", replay: false,
      bar: { time: t2, closeTime: t2 + 60_000, open: 102, high: 103, low: 101, close: 102.5, volume: 3 },
    });
    expect(feed.bars.time).toEqual([t0, t2]);

    feed.takeBars({
      type: "bars", op: "append", replay: false,
      time: [t1], closeTime: [t2], open: [100.5], high: [102], low: [100], close: [102], volume: [12],
    });
    expect(feed.bars.time).toEqual([t0, t1, t2]);
    expect(feed.bars.close).toEqual([100.5, 102, 102.5]);
    expect(events.at(-1)).toEqual({ kind: "bars", replace: true });

    feed.takeUpdate({
      type: "update", replay: false,
      bar: { time: t1, closeTime: t2, open: 100.5, high: 102, low: 100, close: 999, volume: 12 },
    });
    expect(feed.bars.close[1]).toBe(102);
  });

  it("clears stale ghost drawings on replace without drawings, clears meta on reset, and aligns N closed bars onto N+1 with forming bar", () => {
    const feed = new ChartFeed();
    feed.takeIndicator({
      type: "indicator", instanceId: "ind1", op: "replace", replay: false,
      meta: [], time: [1000], values: {}, colors: {},
      drawings: { lines: [], labels: [], boxes: [], tables: [], polylines: [], linefills: [] },
    });
    expect(feed.indicators.get("ind1")?.drawings).not.toBeNull();
    feed.takeIndicator({
      type: "indicator", instanceId: "ind1", op: "replace", replay: false,
      meta: [], time: [1000], values: {}, colors: {},
    });
    expect(feed.indicators.get("ind1")?.drawings).toBeNull();

    feed.takeBars(bars([1000]));
    feed.takeIndicator({
      type: "indicator", instanceId: "rsi", op: "replace", replay: false,
      meta: [{ id: "h1", kind: "hline", price: 70 }], time: [1000], values: { rsi: [50] }, colors: {},
    });
    feed.reset(2);
    expect(feed.indicators.get("rsi")!.meta).toEqual([]);
    expect(feed.indicators.get("rsi")!.values).toEqual({});

    feed.takeBars({
      type: "bars", op: "replace", time: [1000, 2000], closeTime: [2000, 3000],
      open: [10, 11], high: [12, 13], low: [9, 10], close: [11, 12], volume: [100, 200],
      hasMoreBefore: false, limitReached: false, boxSize: null,
    });
    feed.takeUpdate({
      type: "update",
      bar: { time: 3000, closeTime: 4000, open: 12, high: 14, low: 11, close: 13, volume: 75 },
    });
    feed.takeIndicator({
      type: "indicator", instanceId: "volume", op: "replace",
      meta: [{ id: "volume", kind: "plot", title: "Vol", style: "columns" }],
      behindChart: false, noScale: true, time: [1000, 2000],
      values: { volume: [100, 200] }, colors: { volume: ["#26a69a", "#26a69a"] },
    });
    expect(feed.indicators.get("volume")?.values.volume).toEqual([100, 200, null]);
  });

  it("prepends a whole page in place, moving indicator and comparison rows with the bars", () => {
    const feed = new ChartFeed();
    const base = [0, 1, 2, 3].map(minute => minute * 60_000);
    feed.takeBars(page("replace", base, { priceFormat: { precision: 2, minMove: 0.01 } }));
    feed.takeIndicator(plot(base, [10, 20, 30, 40]));
    feed.takeComparison(compare(base, [100, 200, 300, 400]));
    const heldBars = feed.bars;
    const heldValues = feed.indicators.get("rsi")!.values.p;
    const events: unknown[] = [];
    feed.listen(event => events.push(event));

    const older = [-2, -1].map(minute => minute * 60_000);
    const expected = [...older, ...base];  // before the prepend: the feed grows the arrays it was handed in place
    feed.takeBars(page("prepend", older, {
      priceFormat: { precision: 4, minMove: 0.0001 }, hasMoreBefore: true, hasMoreAfter: false, limitReached: false, dropAfter: 0,
    }));

    expect(feed.bars).toBe(heldBars);  // in place: indicator views hold this object
    expect(feed.bars.time).toEqual(expected);
    expect(feed.bars.open).toEqual([-2, -1, 0, 1, 2, 3]);  // every column moved with its rows
    expect(feed.bars.close).toEqual([-1, 0, 1, 2, 3, 4]);
    expect(feed.indicators.get("rsi")!.values.p).toBe(heldValues);  // the rows moved in place too
    expect(heldValues).toEqual([null, null, 10, 20, 30, 40]);
    expect(feed.indicators.get("rsi")!.colors.p).toEqual(["na", "na", "red", "red", "red", "red"]);
    // Pine bar_index drawings are placed at logical x1 - barIndexOffset with x1 still the engine's (old) row: the rows
    // moved right, so the offset moves left by the same count to keep the drawings on their bars.
    expect(feed.indicators.get("rsi")!.barIndexOffset).toBe(-2);
    expect(feed.comparisons.get("cmp")!.value).toEqual([null, null, 100, 200, 300, 400]);
    expect(feed.priceFormat).toEqual({ precision: 4, minMove: 0.0001 });
    expect([feed.hasMoreBefore, feed.hasMoreAfter, feed.limitReached, feed.completeWindow]).toEqual([true, false, false, true]);
    expect(events).toEqual([{ kind: "bars", replace: false, prepended: 2 }]);
  });

  it("prepends a real Market page (10,000 rows) in place", () => {
    const feed = new ChartFeed();
    feed.takeBars(page("replace", [0, 60_000]));
    const times = Array.from({ length: 10_000 }, (_, row) => (row - 10_000) * 60_000);
    feed.takeBars(page("prepend", times, { hasMoreBefore: true, hasMoreAfter: false, limitReached: false }));

    expect(feed.bars.time).toHaveLength(10_002);  // one whole page is the unit the protocol sends
    expect(feed.bars.time[0]).toBe(times[0]);
    expect(feed.bars.time.at(-1)).toBe(60_000);
    expect(feed.completeWindow).toBe(true);
  });

  it("applies a prepend's dropAfter at the newest end, trimming indicator and comparison rows with it", () => {
    const feed = new ChartFeed();
    const base = [0, 1, 2, 3, 4, 5].map(minute => minute * 60_000);
    feed.takeBars(page("replace", base, { hasMoreBefore: true }));
    feed.takeIndicator(plot(base, [10, 20, 30, 40, 50, 60]));
    feed.takeComparison(compare(base, [100, 200, 300, 400, 500, 600]));
    const events: unknown[] = [];
    feed.listen(event => events.push(event));

    // One older row in, five rows the sliding budget evicted at the newest end: the window shrinks below its opening size,
    // which must not leave completeWindow false forever.
    feed.takeBars(page("prepend", [-60_000], { hasMoreBefore: true, hasMoreAfter: true, limitReached: false, dropAfter: 5 }));

    expect(feed.bars.time).toEqual([-60_000, 0]);
    expect(feed.bars.open).toEqual([-1, 0]);
    expect(feed.indicators.get("rsi")!.values.p).toEqual([null, 10]);
    expect(feed.indicators.get("rsi")!.colors.p).toEqual(["na", "red"]);
    expect(feed.indicators.get("rsi")!.barIndexOffset).toBe(-1);
    expect(feed.comparisons.get("cmp")!.value).toEqual([null, 100]);
    expect([feed.hasMoreBefore, feed.hasMoreAfter, feed.completeWindow]).toEqual([true, true, true]);
    expect(events).toEqual([{ kind: "bars", replace: false, prepended: 1, droppedAfter: 5 }]);
  });

  it("keeps the forming bar at the newest end across a prepend", () => {
    const feed = new ChartFeed();
    feed.takeBars(page("replace", [0, 60_000]));
    feed.takeIndicator(plot([0, 60_000], [10, 20]));
    feed.takeUpdate({ type: "update", replay: false, bar: { time: 120_000, closeTime: 180_000, open: 2, high: 12, low: -8, close: 3, volume: 30 } });
    feed.takeIndicator({ ...plot([120_000], [30]), op: "update" });
    expect(feed.indicators.get("rsi")!.values.p).toEqual([10, 20, 30]);

    feed.takeBars(page("prepend", [-120_000, -60_000], { hasMoreBefore: true, hasMoreAfter: false, limitReached: false }));
    expect(feed.bars.time).toEqual([-120_000, -60_000, 0, 60_000, 120_000]);
    expect(feed.indicators.get("rsi")!.values.p).toEqual([null, null, 10, 20, 30]);  // the forming row moved with the rest
    expect(feed.indicators.get("rsi")!.barIndexOffset).toBe(-2);
    expect(feed.completeWindow).toBe(true);
  });

  it("keeps a prepend's negative barIndexOffset through live indicator rows until the next replace", () => {
    const feed = new ChartFeed();
    const base = [0, 1, 2].map(minute => minute * 60_000);
    feed.takeBars(page("replace", base));
    feed.takeIndicator(plot(base, [10, 20, 30]));
    feed.takeBars(page("prepend", [-120_000, -60_000], { hasMoreBefore: true }));
    const data = feed.indicators.get("rsi")!;
    expect(data.barIndexOffset).toBe(-2);
    // Forming ticks and appends arrive with the engine's offset 0 while a backfill is running: they must not raise the
    // negative mapping, or a bar_index drawing jumps off its bar until the closing replace.
    feed.takeIndicator({ ...plot([180_000], [40]), op: "update", barIndexOffset: 0 });
    expect(data.barIndexOffset).toBe(-2);
    feed.takeIndicator({ ...plot([240_000], [50]), op: "append", barIndexOffset: 0 });
    expect(data.barIndexOffset).toBe(-2);
    // The replace that recomputes the window carries the absolute mapping again.
    feed.takeIndicator({ ...plot(feed.bars.time, [1, 2, 3, 4, 5]), barIndexOffset: 0 });
    expect(data.barIndexOffset).toBe(0);
  });

  it("clears the forming bar when a prepend's budget eviction took the newest rows", () => {
    const feed = new ChartFeed();
    feed.takeBars(page("replace", [0, 60_000]));
    feed.takeUpdate({ type: "update", replay: false, bar: { time: 120_000, closeTime: 180_000, open: 2, high: 12, low: -8, close: 3, volume: 30 } });
    expect(feed.bars.time.at(-1)).toBe(120_000);
    // The backend evicted the newest closed rows and its forming bar in one step: re-applying the old forming row would
    // show a candle the feed dropped.
    feed.takeBars(page("prepend", [-60_000], { hasMoreBefore: true, hasMoreAfter: true, limitReached: false, dropAfter: 2 }));
    expect(feed.bars.time).toEqual([-60_000]);
  });

  it("records the time range a sliced replace carried, and none for a whole-window replace", () => {
    const feed = new ChartFeed();
    const base = [0, 1, 2, 3].map(minute => minute * 60_000);
    feed.takeBars(page("replace", base));
    feed.takeIndicator(plot(base, [10, 20, 30, 40]));
    expect(feed.indicators.get("rsi")!.coverage).toBeNull();
    feed.takeIndicator(plot([1, 2].map(minute => minute * 60_000), [20, 30], { barIndexOffset: 1 }));
    expect(feed.indicators.get("rsi")!.coverage).toEqual({ from: 60_000, to: 120_000 });
  });

  it("drops the oldest rows an append's dropBefore names, shifting rows and offsets with it", () => {
    const feed = new ChartFeed();
    const base = [0, 1, 2, 3, 4, 5].map(minute => minute * 60_000);
    feed.takeBars(page("replace", base, { hasMoreBefore: true }));
    feed.takeIndicator(plot(base, [10, 20, 30, 40, 50, 60]));
    feed.takeComparison(compare(base, [100, 200, 300, 400, 500, 600]));
    const events: unknown[] = [];
    feed.listen(event => events.push(event));

    feed.takeBars(page("append", [6, 7].map(minute => minute * 60_000), { dropBefore: 3 }));

    expect(feed.bars.time).toEqual([3, 4, 5, 6, 7].map(minute => minute * 60_000));
    expect(feed.bars.open).toEqual([3, 4, 5, 6, 7]);
    expect(feed.indicators.get("rsi")!.values.p).toEqual([40, 50, 60]);
    expect(feed.indicators.get("rsi")!.barIndexOffset).toBe(3);
    expect(feed.comparisons.get("cmp")!.value).toEqual([400, 500, 600]);
    expect(feed.hasMoreBefore).toBe(true);  // the dropped rows stay reachable by extending back
    // A front drop moves every row's index: the event carries the count so the view can move its window with it.
    expect(events).toEqual([{ kind: "bars", replace: false, droppedBefore: 3 }]);
    expect(feed.completeWindow).toBe(true);
  });

  it("holds a split replace until its window is whole, through a prepend that lands mid-split", () => {
    const feed = new ChartFeed();
    const events: unknown[] = [];
    feed.listen(event => events.push(event));
    const flags = { hasMoreBefore: true, hasMoreAfter: false, limitReached: false };
    feed.takeBars(page("replace", [0, 60_000], { ...flags, windowRows: 6 }));
    expect(feed.completeWindow).toBe(false);
    feed.takeBars(page("append", [120_000, 180_000]));
    expect(feed.completeWindow).toBe(false);

    // A prepend page is whole on arrival but must not end the hold: its rows are older than the pieces still coming, so the
    // whole-window row count moves with them.
    feed.takeBars(page("prepend", [-60_000], flags));
    expect(feed.completeWindow).toBe(false);
    expect(feed.bars.time).toEqual([-60_000, 0, 60_000, 120_000, 180_000]);

    feed.takeBars(page("append", [240_000, 300_000]));
    expect(feed.completeWindow).toBe(true);
    expect(feed.bars.time).toEqual([-60_000, 0, 60_000, 120_000, 180_000, 240_000, 300_000]);
    expect(events.at(-1)).toEqual({ kind: "bars", replace: true });
  });

  it("aligns an indicator replace that covers only a middle slice, with gaps outside and its own barIndexOffset", () => {
    const feed = new ChartFeed();
    const base = [0, 1, 2, 3, 4, 5].map(minute => minute * 60_000);
    feed.takeBars(page("replace", base));
    feed.takeIndicator(plot(base, [10, 20, 30, 40, 50, 60]));
    const held = feed.indicators.get("rsi")!;

    // 2A still computes the whole window but sends only the rows around the visible range: the item's own times say which,
    // and the backend adds the slice's leading rows to barIndexOffset (2 here: engine 0 plus 2 rows before the slice).
    feed.takeIndicator(plot([2, 3, 4].map(minute => minute * 60_000), [30, 40, 50], { barIndexOffset: 2, behindChart: true, noScale: true }));

    expect(feed.indicators.get("rsi")).toBe(held);
    expect(held.values.p).toEqual([null, null, 30, 40, 50, null]);
    expect(held.colors.p).toEqual(["na", "na", "red", "red", "red", "na"]);
    // By-time alignment subtracts the slice's lead again: Pine bar_index maps to the same rows a full-window replace would.
    expect(held.barIndexOffset).toBe(0);
    expect([held.behindChart, held.noScale]).toEqual([true, true]);
  });

  it("aligns a comparison replace that covers only a middle slice", () => {
    const feed = new ChartFeed();
    const base = [0, 1, 2, 3, 4, 5].map(minute => minute * 60_000);
    feed.takeBars(page("replace", base, { priceFormat: { precision: 2, minMove: 0.01 } }));
    feed.takeComparison(compare(base, [100, 200, 300, 400, 500, 600]));
    const held = feed.comparisons.get("cmp")!;

    feed.takeComparison(compare([1, 2, 3].map(minute => minute * 60_000), [210, 310, 410], { priceFormat: { precision: 4, minMove: 0.0001 } }));

    expect(feed.comparisons.get("cmp")).toBe(held);
    expect(held.value).toEqual([null, 210, 310, 410, null, null]);
    expect(held.priceFormat).toEqual({ precision: 4, minMove: 0.0001 });
  });

  it("delivers the same bars, indicator values and comparison values as a full-window replace (T5)", () => {
    const times = [0, 1, 2, 3, 4, 5, 6, 7, 8].map(minute => minute * 60_000);
    const values = times.map((_, row) => 10 + row * 2);
    const closes = times.map((_, row) => 100 + row * 10);
    const format = { precision: 2, minMove: 0.01 };
    const flags = { hasMoreBefore: true, hasMoreAfter: false, limitReached: false };

    // Today's path: one whole-window replace, then a whole-window indicator and comparison replace.
    const whole = new ChartFeed();
    whole.takeBars(page("replace", times, { priceFormat: format, ...flags }));
    whole.takeIndicator(plot(times, values));
    whole.takeComparison(compare(times, closes));

    // 2A's path: the newest page opens the chart, an older page is prepended, and the indicator/comparison replaces cover
    // only a slice spanning the page boundary.
    const sliced = new ChartFeed();
    sliced.takeBars(page("replace", times.slice(3), { priceFormat: format, ...flags }));
    sliced.takeIndicator(plot(times.slice(3), values.slice(3)));
    sliced.takeComparison(compare(times.slice(3), closes.slice(3)));
    sliced.takeBars(page("prepend", times.slice(0, 3), { ...flags, dropAfter: 0 }));
    const slice = times.slice(2, 7);
    sliced.takeIndicator(plot(slice, values.slice(2, 7), { barIndexOffset: 0 }));
    sliced.takeComparison(compare(slice, closes.slice(2, 7)));

    expect(sliced.bars).toEqual(whole.bars);
    expect(sliced.completeWindow).toBe(true);
    // Every value the slice carries is exactly the full-window computation's value for that bar time; the rows it does not
    // carry are the documented gaps, not values.
    const indicator = sliced.indicators.get("rsi")!;
    const comparison = sliced.comparisons.get("cmp")!;
    slice.forEach((time, row) => {
      const index = sliced.bars.time.indexOf(time);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(indicator.values.p[index]).toBe(values[2 + row]);
      expect(comparison.value[index]).toBe(closes[2 + row]);
      expect(whole.indicators.get("rsi")!.values.p[index]).toBe(values[2 + row]);
      expect(whole.comparisons.get("cmp")!.value[index]).toBe(closes[2 + row]);
    });
    for (let index = 0; index < sliced.bars.time.length; index++) {
      const time = sliced.bars.time[index];
      if (!slice.includes(time)) expect(indicator.values.p[index]).toBeNull();
    }
  });
});

// The batch that carries feed events to the view: a prepend is a shift only (following the bars would rebuild the window
// the two-sided series window exists to avoid), an append with a front drop is both.
describe("feed events into the chart's frame batch", () => {
  it("records a prepend as shift counts alone, an append's drop as a shift beside the bars", () => {
    const pending = createPendingFeedBatch();
    recordFeedEvent(pending, { kind: "bars", replace: false, prepended: 2, droppedAfter: 1 });
    expect([pending.bars, pending.prepended, pending.droppedBefore, pending.droppedAfter]).toEqual([false, 2, 0, 1]);

    recordFeedEvent(pending, { kind: "bars", replace: false, droppedBefore: 3 });
    expect([pending.bars, pending.prepended, pending.droppedBefore, pending.droppedAfter]).toEqual([true, 2, 3, 1]);

    recordFeedEvent(pending, { kind: "bars", replace: true });
    expect(pending.replace).toBe(true);
  });
});
