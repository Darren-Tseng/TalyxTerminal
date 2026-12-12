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

describe("chart stream golden fixtures", () => {
  it("freezes the field set of every item (a backend-only or wire-only field fails here)", () => {
    for (const [name, keys] of Object.entries(EXPECTED_KEYS)) {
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
