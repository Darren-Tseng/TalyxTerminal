/* The chart stream's item shapes are hand-mirrored between the backend (modules/chart/backend/flows.py and
   streams.py) and wire.ts. These golden fixtures are built by the real Python builders
   (tests/unit/chart/stream_fixtures.py) and fed through ChartFeed here, so a shape change that only lands on
   one side fails a test. Regenerate them with: python -m tests.unit.chart.stream_fixtures --write */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ChartFeed } from "./feed";
import type { ChartItem } from "./wire";

type BarsItem = Extract<ChartItem, { type: "bars" }>;
type IndicatorItem = Extract<ChartItem, { type: "indicator" }>;
type ComparisonItem = Extract<ChartItem, { type: "comparison" }>;
type UpdateItem = Extract<ChartItem, { type: "update" }>;
interface SplitFixture { frameBudget: number; pieces: BarsItem[] }

const FOLDER = new URL("../../../tests/fixtures/chart/stream/", import.meta.url);
const read = <T,>(name: string): T => {
  const path = fileURLToPath(new URL(name, FOLDER));
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (error) {
    throw new Error(
      `${path} could not be read (${String(error)}); regenerate the chart stream fixtures with: ` +
      "python -m tests.unit.chart.stream_fixtures --write",
    );
  }
};
/** ChartFeed keeps an item's arrays by reference (indicator views read the bars it applied), so a test that
    still reads the fixture afterwards feeds a copy rather than letting the feed grow the loaded item. */
const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const bars = (name: string) => read<BarsItem>(name);
const indicator = (name: string) => read<IndicatorItem>(name);
const comparison = (name: string) => read<ComparisonItem>(name);
const updateItem = (name: string) => read<UpdateItem>(name);

// The same field sets tests/unit/chart/test_stream_fixtures.py asserts: the Python side freezes what the backend
// produces, this side freezes what wire.ts has to be able to read.
const EXPECTED_KEYS: Record<string, string[]> = {
  "bars_replace.json": ["type", "op", "replay", "time", "closeTime", "open", "high", "low", "close", "volume",
    "priceFormat", "hasMoreBefore", "hasMoreAfter", "limitReached"],
  "bars_append.json": ["type", "op", "replay", "time", "closeTime", "open", "high", "low", "close", "volume"],
  "bars_splice.json": ["type", "op", "replay", "time", "closeTime", "open", "high", "low", "close", "volume", "start"],
  "bars_replace_split.json": ["frameBudget", "pieces"],
  "indicator_replace.json": ["type", "instanceId", "op", "replay", "time", "colors", "values", "meta",
    "behindChart", "noScale", "barIndexOffset"],
  "indicator_append.json": ["type", "instanceId", "op", "replay", "time", "colors", "values", "barIndexOffset"],
  "indicator_update.json": ["type", "instanceId", "op", "replay", "time", "colors", "values", "barIndexOffset"],
  "comparison_replace.json": ["type", "comparisonId", "op", "time", "value", "priceFormat"],
  "comparison_append.json": ["type", "comparisonId", "op", "time", "value"],
  "comparison_update.json": ["type", "comparisonId", "op", "time", "value"],
  "update.json": ["type", "replay", "bar"],
};

const sorted = (values: string[]) => [...values].sort();

// Phase 2A's shapes (protocol 8.1-8.3): an incremental prepend page with its tail drop, an append whose budget evicted
// the oldest rows, and indicator/comparison replaces that cover only a middle slice of their window.
const WINDOW_FIXTURE = "bars_window_12.json";
const NEW_EXPECTED_KEYS: Record<string, string[]> = {
  "bars_window_12.json": ["type", "op", "replay", "time", "closeTime", "open", "high", "low", "close", "volume",
    "priceFormat", "hasMoreBefore", "hasMoreAfter", "limitReached"],
  "prepend_page.json": ["type", "op", "replay", "time", "closeTime", "open", "high", "low", "close", "volume",
    "priceFormat", "hasMoreBefore", "hasMoreAfter", "limitReached", "dropAfter"],
  "append_with_drop.json": ["type", "op", "replay", "time", "closeTime", "open", "high", "low", "close", "volume", "dropBefore"],
  "indicator_slice.json": ["type", "instanceId", "op", "replay", "time", "colors", "values", "meta",
    "behindChart", "noScale", "barIndexOffset"],
  "comparison_slice.json": ["type", "comparisonId", "op", "time", "value", "priceFormat"],
};

describe("chart stream golden fixtures", () => {
  it("freezes the field set of every item (a backend-only or wire-only field fails here)", () => {
    const expected = { ...EXPECTED_KEYS, ...NEW_EXPECTED_KEYS };
    for (const [name, keys] of Object.entries(expected)) {
      expect(sorted(Object.keys(read<object>(name))), name).toEqual(sorted(keys));
    }
    // flows' update item carries the feed's forming row verbatim, and bars.row also has the orderflow columns;
    // wire.ts types only the seven OHLCV ones (ChartFeed ignores the rest).
    expect(sorted(Object.keys(updateItem("update.json").bar))).toEqual(sorted([
      "time", "closeTime", "open", "high", "low", "close", "volume", "buyVolume", "sellVolume", "delta",
    ]));
  });

  it("applies a bars replace: rows, price format and window flags", () => {
    const item = bars("bars_replace.json");
    const feed = new ChartFeed();
    feed.takeBars(copy(item));
    expect(feed.bars.time).toEqual(item.time);
    expect(feed.bars.close).toEqual(item.close);
    expect(feed.bars.volume).toEqual(item.volume);
    expect(feed.priceFormat).toEqual(item.priceFormat);
    expect(feed.hasMoreBefore).toBe(true);
    expect(feed.hasMoreAfter).toBe(false);
    expect(feed.limitReached).toBe(false);
    expect(feed.partial).toBe(false);
    expect(feed.loaded).toBe(true);
    // bars_item does not send windowRows on a replace: the emitted rows are the window.
    expect(feed.completeWindow).toBe(true);
  });

  it("appends the newer bars after a replace", () => {
    const feed = new ChartFeed();
    const replace = bars("bars_replace.json");
    const append = bars("bars_append.json");
    feed.takeBars(copy(replace));
    feed.takeBars(copy(append));
    expect(feed.bars.time).toEqual([...replace.time, ...append.time]);
    expect(feed.bars.close).toEqual([...replace.close, ...append.close]);
    expect(feed.bars.time).toHaveLength(8);
    expect(feed.completeWindow).toBe(true);
  });

  it("splices the revised tail from the start index the item names", () => {
    const feed = new ChartFeed();
    const replace = bars("bars_replace.json");
    const splice = bars("bars_splice.json");
    feed.takeBars(copy(replace));
    expect(splice.start).toBe(4);
    feed.takeBars(copy(splice));
    expect(feed.bars.time).toEqual([...replace.time.slice(0, splice.start!), ...splice.time]);
    expect(feed.bars.close).toEqual([...replace.close.slice(0, splice.start!), ...splice.close]);
    expect(feed.bars.time).toHaveLength(8);
  });

  it("holds a split replace until its pieces complete the window, then matches the unsplit item", () => {
    const split = read<SplitFixture>("bars_replace_split.json");
    const whole = bars("bars_replace.json");
    expect(split.frameBudget).toBeGreaterThan(0);
    expect(split.pieces.length).toBeGreaterThan(1);
    expect(split.pieces.map(piece => piece.op)).toEqual(["replace", ...split.pieces.slice(1).map(() => "append")]);
    // streams.split (the emitter) records the unsplit window size on the first piece.
    expect(split.pieces[0].windowRows).toBe(whole.time.length);

    const splitFeed = new ChartFeed();
    const completes: boolean[] = [];
    splitFeed.listen(event => {
      if (event.kind === "bars" && event.replace) completes.push(splitFeed.completeWindow);
    });
    for (const piece of split.pieces) splitFeed.takeBars(copy(piece));

    const wholeFeed = new ChartFeed();
    wholeFeed.takeBars(copy(whole));
    expect(splitFeed.completeWindow).toBe(true);
    expect(completes.at(-1)).toBe(true);
    expect(completes.slice(0, -1).every(complete => complete === false)).toBe(true);
    expect(splitFeed.bars).toEqual(wholeFeed.bars);
    expect(splitFeed.priceFormat).toEqual(wholeFeed.priceFormat);
    expect(splitFeed.hasMoreBefore).toBe(wholeFeed.hasMoreBefore);
    expect(splitFeed.hasMoreAfter).toBe(wholeFeed.hasMoreAfter);
    expect(splitFeed.limitReached).toBe(wholeFeed.limitReached);
  });

  it("aligns an indicator replace to the bars by time", () => {
    const feed = new ChartFeed();
    feed.takeBars(copy(bars("bars_replace.json")));
    feed.takeBars(copy(bars("bars_append.json")));  // 8 bars: the fixture's six rows are the older ones
    const item = indicator("indicator_replace.json");
    feed.takeIndicator(copy(item));
    const held = feed.indicators.get(item.instanceId)!;
    expect(held.values.fast).toEqual([...item.values.fast, null, null]);
    expect(held.values.slow).toEqual([...item.values.slow, null, null]);
    expect(held.colors.fast).toEqual([...item.colors.fast, "na", "na"]);
    expect(held.meta).toEqual(item.meta);
    expect(held.behindChart).toBe(false);
    expect(held.noScale).toBe(false);
  });

  it("applies indicator appends and updates to the rows they name", () => {
    const feed = new ChartFeed();
    const replace = indicator("indicator_replace.json");
    feed.takeBars(copy(bars("bars_replace.json")));
    feed.takeIndicator(copy(replace));
    feed.takeBars(copy(bars("bars_append.json")));

    const append = indicator("indicator_append.json");
    feed.takeIndicator(copy(append));
    const held = feed.indicators.get(append.instanceId)!;
    expect(held.values.fast).toEqual([...replace.values.fast, ...append.values.fast]);
    expect(held.colors.slow).toEqual([...replace.colors.slow, ...append.colors.slow]);

    const forming = updateItem("update.json");
    feed.takeUpdate(copy(forming));
    const update = indicator("indicator_update.json");
    feed.takeIndicator(copy(update));
    expect(feed.bars.time.at(-1)).toBe(forming.bar.time);
    expect(held.values.fast.at(-1)).toBe(update.values.fast[0]);
    expect(held.values.slow.at(-1)).toBe(update.values.slow[0]);
  });

  it("applies a comparison replace, append and update", () => {
    const feed = new ChartFeed();
    const replace = comparison("comparison_replace.json");
    feed.takeBars(copy(bars("bars_replace.json")));
    feed.takeComparison(copy(replace));
    const held = feed.comparisons.get(replace.comparisonId)!;
    expect(held.value).toEqual(replace.value);
    expect(held.priceFormat).toEqual(replace.priceFormat);

    feed.takeBars(copy(bars("bars_append.json")));
    const append = comparison("comparison_append.json");
    feed.takeComparison(copy(append));
    expect(held.value).toEqual([...replace.value, ...append.value]);

    feed.takeUpdate(copy(updateItem("update.json")));
    const update = comparison("comparison_update.json");
    feed.takeComparison(copy(update));
    expect(held.value.at(-1)).toBe(update.value[0]);
    expect(held.value).toHaveLength(feed.bars.time.length);
  });

  it("forms the newest bar from the update item", () => {
    const feed = new ChartFeed();
    const replace = bars("bars_replace.json");
    feed.takeBars(copy(replace));
    const update = updateItem("update.json");
    feed.takeUpdate(copy(update));
    expect(feed.bars.time).toEqual([...replace.time, update.bar.time]);
    expect(feed.bars.close.at(-1)).toBe(update.bar.close);
    expect(feed.bars.time.at(-1)).toBe(update.bar.time);
  });
});

// Phase 2A's items, built by the same real emitters once the backend builder lands them. They freeze the shapes the backend
// sends for an incremental window: a whole prepend page with its tail drop, an append whose budget evicted the oldest rows,
// and indicator/comparison replaces that cover only a middle slice of the window.
describe("chart stream 2A fixtures: prepend, drops and slices", () => {
  it("prepends a whole page, moves the indicator and comparison rows with it and applies its flags and format", () => {
    const base = bars("bars_replace.json");
    const item = bars("prepend_page.json");
    const indicatorItem = indicator("indicator_replace.json");
    const comparisonItem = comparison("comparison_replace.json");
    expect(item.op).toBe("prepend");
    expect(item.dropAfter).toBe(0);
    expect(item.time.at(-1)!).toBeLessThan(base.time[0]);  // the page is older history, not a rewrite
    expect(item.time).toHaveLength(2);

    const feed = new ChartFeed();
    feed.takeBars(copy(base));
    feed.takeIndicator(copy(indicatorItem));
    feed.takeComparison(copy(comparisonItem));
    const heldBars = feed.bars;
    feed.takeBars(copy(item));

    expect(feed.bars).toBe(heldBars);  // in place: the chart's series read this object
    expect(feed.bars.time).toEqual([...item.time, ...base.time]);
    expect(feed.bars.close).toEqual([...item.close, ...base.close]);
    expect(feed.bars.volume).toEqual([...item.volume, ...base.volume]);
    expect(feed.priceFormat).toEqual(item.priceFormat);
    expect([feed.hasMoreBefore, feed.hasMoreAfter, feed.limitReached]).toEqual([true, false, false]);
    expect(feed.loaded).toBe(true);
    expect(feed.completeWindow).toBe(true);
    // Every row of the opening window moved right by the page; the rows the new page does not carry stay absent.
    const indicatorHeld = feed.indicators.get(indicatorItem.instanceId)!;
    expect(indicatorHeld.values.fast.slice(item.time.length)).toEqual(indicatorItem.values.fast);
    expect(indicatorHeld.values.fast.slice(0, item.time.length)).toEqual(item.time.map(() => null));
    expect(indicatorHeld.colors.fast.slice(0, item.time.length)).toEqual(item.time.map(() => "na"));
    // x1 is still the engine's row and the rows moved right: the offset moves left by the prepended count.
  expect(indicatorHeld.barIndexOffset).toBe(-item.time.length);
    expect(feed.comparisons.get(comparisonItem.comparisonId)!.value.slice(item.time.length)).toEqual(comparisonItem.value);
  });

  it("appends newer rows and drops the oldest ones the append's dropBefore names", () => {
    const base = bars("bars_replace.json");
    const item = bars("append_with_drop.json");
    const indicatorItem = indicator("indicator_replace.json");
    const comparisonItem = comparison("comparison_replace.json");
    expect(item.op).toBe("append");
    expect(item.dropBefore).toBeGreaterThan(0);
    expect(item.time[0]).toBeGreaterThan(base.time.at(-1)!);  // newer rows

    const feed = new ChartFeed();
    feed.takeBars(copy(base));
    feed.takeIndicator(copy(indicatorItem));
    feed.takeComparison(copy(comparisonItem));
    const drop = item.dropBefore!;
    feed.takeBars(copy(item));

    expect(feed.bars.time).toEqual([...base.time.slice(drop), ...item.time]);
    expect(feed.bars.close).toEqual([...base.close.slice(drop), ...item.close]);
    expect(feed.hasMoreBefore).toBe(true);  // the evicted rows stay reachable by extending back
    expect(feed.completeWindow).toBe(true);
    const indicatorHeld = feed.indicators.get(indicatorItem.instanceId)!;
    expect(indicatorHeld.values.fast).toEqual(indicatorItem.values.fast.slice(drop));
    expect(indicatorHeld.barIndexOffset).toBe(drop);
    expect(feed.comparisons.get(comparisonItem.comparisonId)!.value).toEqual(comparisonItem.value.slice(drop));
  });

  it("aligns an indicator replace that covers only a middle slice of the window", () => {
    const item = indicator("indicator_slice.json");
    const window = bars(WINDOW_FIXTURE);
    expect(item.op).toBe("replace");
    expect(item.time.length).toBeGreaterThan(0);
    expect(item.time.length).toBeLessThan(window.time.length);  // a slice, not the whole window

    const feed = new ChartFeed();
    feed.takeBars(copy(window));
    feed.takeIndicator(copy(item));
    const held = feed.indicators.get(item.instanceId)!;

    expect(held.values.fast).toHaveLength(window.time.length);
    window.time.forEach((time, index) => {
      const row = item.time.indexOf(time);
      if (row >= 0) expect(held.values.fast[index], String(time)).toBe(item.values.fast[row]);
      else expect(held.values.fast[index], String(time)).toBeNull();
    });
    // A middle slice: both ends of the window are gaps until a slice covering them arrives.
    expect(held.values.fast[0]).toBeNull();
    expect(held.values.fast.at(-1)).toBeNull();
    expect(held.colors.fast[0]).toBe("na");
    expect(held.meta).toEqual(item.meta);
    expect([held.behindChart, held.noScale]).toEqual([false, false]);
    // The emitter adds the slice's leading rows to barIndexOffset; by-time alignment takes them back out, so Pine's
    // bar_index maps exactly as it would after a whole-window replace.
    expect(held.barIndexOffset).toBe(0);
  });

  it("aligns a comparison replace that covers only a middle slice of the window", () => {
    const item = comparison("comparison_slice.json");
    const window = bars(WINDOW_FIXTURE);
    expect(item.op).toBe("replace");
    expect(item.time.length).toBeLessThan(window.time.length);

    const feed = new ChartFeed();
    feed.takeBars(copy(window));
    feed.takeComparison(copy(item));
    const held = feed.comparisons.get(item.comparisonId)!;

    expect(held.value).toHaveLength(window.time.length);
    window.time.forEach((time, index) => {
      const row = item.time.indexOf(time);
      if (row >= 0) expect(held.value[index], String(time)).toBe(item.value[row]);
      else expect(held.value[index], String(time)).toBeNull();
    });
    expect(held.value[0]).toBeNull();
    expect(held.value.at(-1)).toBeNull();
    expect(held.priceFormat).toEqual(item.priceFormat);
  });
});
