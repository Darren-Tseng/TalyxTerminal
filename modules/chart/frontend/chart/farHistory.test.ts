/* Switching timeframe deep in history: the new series opens on the newest bars, so the place the view shows is
   paged in by fetchOlder. Until that window reaches the place, the chart must stay on the window it has — applying
   every intermediate page would hop the view through the pages the backfill reads, and a window arriving mid-request
   must not clear the in-flight guard and start a second backfill beside the first. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChartBinding } from "./binding";
import type { HistoryRange } from "./bindingHistory";
import { createPendingFeedBatch, flushFeedBatch, type FeedFlushHost } from "./bindingStream";
import { ChartFeed } from "../feed";
import { store, type ChartEntry } from "../store";
import type { ChartDocument } from "../wire";

const INSTRUMENT = "binance:BTCUSDT";

function doc(timeframe: string, keepCenter = true): ChartDocument {
  return {
    id: "c1",
    instrument: { instrumentId: INSTRUMENT, displaySymbol: "BTCUSDT", venueId: "binance", calendarId: "24_7" },
    series: { seriesId: `${INSTRUMENT}:${timeframe}`, instrumentId: INSTRUMENT, timeframe },
    chartType: "candles",
    projection: {},
    panes: [{ id: "price", height: 3, collapsed: false }],
    indicators: [],
    drawings: {},
    comparisons: [],
    display: { keepCenterOnTimeframe: keepCenter },
    layers: [],
  } as unknown as ChartDocument;
}

function seed(feed: ChartFeed) {
  store.setState({
    charts: {
      c1: {
        chart: null, feed, status: null, indicatorErrors: {}, replay: null, error: null,
        hover: null, pricePointer: null, selectedDrawing: null, focus: null, exchangeZone: "UTC",
        atStart: false, autoScale: true, footprintDegraded: null, heatmapState: null, domBook: null,
      } as ChartEntry,
    },
  });
}

function replaceBars(feed: ChartFeed, times: number[], hasMoreBefore: boolean) {
  feed.takeBars({
    type: "bars", op: "replace",
    time: times, closeTime: times.map(time => time + 300_000),
    open: times.map(() => 100), high: times.map(() => 105), low: times.map(() => 95),
    close: times.map(() => 102), volume: times.map(() => 10),
    hasMoreBefore, limitReached: false, windowRows: times.length,
  });
}

/** One piece of a window the backend split across stream frames (streams.split): the first piece is a replace
    announcing the whole window with windowRows, the rest are appends. */
function barsPiece(times: number[], op: "replace" | "append", windowRows?: number) {
  return {
    type: "bars" as const, op,
    time: times, closeTime: times.map(time => time + 300_000),
    open: times.map(() => 100), high: times.map(() => 105), low: times.map(() => 95),
    close: times.map(() => 102), volume: times.map(() => 10),
    hasMoreBefore: true, limitReached: false,
    ...(windowRows === undefined ? {} : { windowRows }),
  };
}

function makeHost(overrides: Partial<FeedFlushHost> & { state: { backfilling: boolean; keepCenterAt: number | null } }) {
  const { state, ...rest } = overrides;
  const view = {
    setFormat: vi.fn(), setBars: vi.fn(), centerOn: vi.fn(() => true), resetView: vi.fn(),
  };
  const host: FeedFlushHost = {
    chartId: "c1",
    view: view as never,
    document: doc("5m"),
    futureFor: `${INSTRUMENT}:5m`,
    calendarAnchoredAt: null,
    barsSeries: `${INSTRUMENT}:1h`,
    barsTimeframe: "1h",
    barsInstrument: INSTRUMENT,
    barsBrick: false,
    get backfilling() { return state.backfilling; },
    set backfilling(value: boolean) { state.backfilling = value; },
    get keepCenterAt() { return state.keepCenterAt; },
    setKeepCenter: (time: number | null) => { state.keepCenterAt = time; },
    clearKeepCenter: () => { state.keepCenterAt = null; },
    series: {
      rebuildAllIndicators: vi.fn(), resetAllComparisons: vi.fn(), getIndicator: vi.fn(), getComparison: vi.fn(),
    } as never,
    documentChanged: vi.fn(),
    scaleStale: () => false,
    build: vi.fn(),
    format: () => ({ precision: 2, minMove: 0.01 }),
    reloadCalendarAnchored: vi.fn(),
    syncIndicators: vi.fn(),
    syncComparisons: vi.fn(),
    syncResearch: vi.fn(),
    syncEventMarks: vi.fn(),
    showFocus: vi.fn(),
    resendView: vi.fn(),
    onBarsReplaced: vi.fn(),
    ...rest,
  };
  return { host, view };
}

afterEach(() => {
  store.setState({ charts: {} });
});

describe("timeframe switch deep in history", () => {
  // 1h history from 0 to 100_000 ms; the view's middle is 1_500 ms (deep in that history). Switching to 5m opens on the
  // newest 5m window 10_000_000..10_000_999 ms — nowhere near the place to keep.
  const centre = 1_500;
  const newest5m = Array.from({ length: 50 }, (_, index) => 10_000_000 + index * 300_000);

  it("keeps the current window and asks for history instead of hopping to the newest bars", () => {
    const feed = new ChartFeed();
    seed(feed);
    replaceBars(feed, newest5m, true);
    const state = { backfilling: false, keepCenterAt: centre };
    const fetchOlder = vi.fn();
    const { host, view } = makeHost({ state, fetchOlder });

    const batch = createPendingFeedBatch();
    batch.replace = true;
    flushFeedBatch(host, batch, null);

    expect(view.setBars).not.toHaveBeenCalled();
    expect(view.centerOn).not.toHaveBeenCalled();
    expect(view.resetView).not.toHaveBeenCalled();
    expect(fetchOlder).toHaveBeenCalledTimes(1);
    expect(fetchOlder).toHaveBeenCalledWith({ to: centre });
    expect(state.keepCenterAt).toBe(centre);
    // The series identity the view shows has not advanced: the window was not applied.
    expect(host.barsTimeframe).toBe("1h");
    expect(host.barsSeries).toBe(`${INSTRUMENT}:1h`);
  });

  it("neither applies a window that arrives mid-request nor clears the in-flight history guard", () => {
    const feed = new ChartFeed();
    seed(feed);
    replaceBars(feed, newest5m, true);
    const state = { backfilling: true, keepCenterAt: centre };
    const fetchOlder = vi.fn();
    const { host, view } = makeHost({ state, fetchOlder });

    const batch = createPendingFeedBatch();
    batch.replace = true;
    flushFeedBatch(host, batch, null);

    expect(view.setBars).not.toHaveBeenCalled();
    expect(fetchOlder).not.toHaveBeenCalled();  // one request at a time; the settle chains the next
    expect(state.backfilling).toBe(true);       // the request in flight still owns the guard
    expect(state.keepCenterAt).toBe(centre);
  });

  it("applies the window and centres once when history reaches the place to keep", () => {
    const feed = new ChartFeed();
    seed(feed);
    replaceBars(feed, [1_000, centre, ...newest5m], true);
    const state = { backfilling: true, keepCenterAt: centre };
    const fetchOlder = vi.fn();
    const { host, view } = makeHost({ state, fetchOlder });

    const batch = createPendingFeedBatch();
    batch.replace = true;
    flushFeedBatch(host, batch, null);

    expect(view.setBars).toHaveBeenCalledTimes(1);
    expect(view.centerOn).toHaveBeenCalledTimes(1);
    expect(view.centerOn).toHaveBeenCalledWith(centre, false);
    expect(view.resetView).not.toHaveBeenCalled();
    expect(fetchOlder).not.toHaveBeenCalled();
    expect(state.keepCenterAt).toBeNull();
    expect(host.barsTimeframe).toBe("5m");
    expect(host.barsSeries).toBe(`${INSTRUMENT}:5m`);
  });

  it("settles on the earliest bar of the window when no source has history back to the place", () => {
    const feed = new ChartFeed();
    seed(feed);
    replaceBars(feed, newest5m, false);
    const state = { backfilling: false, keepCenterAt: centre };
    const fetchOlder = vi.fn();
    const { host, view } = makeHost({ state, fetchOlder });

    const batch = createPendingFeedBatch();
    batch.replace = true;
    flushFeedBatch(host, batch, null);

    expect(fetchOlder).not.toHaveBeenCalled();
    expect(view.setBars).toHaveBeenCalledTimes(1);
    expect(view.centerOn).toHaveBeenCalledWith(newest5m[0], false);
    expect(view.resetView).not.toHaveBeenCalled();
    expect(state.keepCenterAt).toBeNull();
    expect(host.barsTimeframe).toBe("5m");
  });

  it("does not put a tiny filling page of the new series on the screen while the place is being kept", () => {
    const feed = new ChartFeed();
    seed(feed);
    feed.takeBars({
      type: "bars", op: "replace",
      time: [10_000_000], closeTime: [10_300_000],
      open: [100], high: [105], low: [95], close: [102], volume: [10],
      hasMoreBefore: true, limitReached: false, partial: true, windowRows: 1,
    });
    const state = { backfilling: false, keepCenterAt: centre };
    const fetchOlder = vi.fn();
    const { host, view } = makeHost({ state, fetchOlder });

    const batch = createPendingFeedBatch();
    batch.replace = true;
    flushFeedBatch(host, batch, null);

    expect(view.setBars).not.toHaveBeenCalled();
    expect(view.resetView).not.toHaveBeenCalled();
    expect(fetchOlder).not.toHaveBeenCalled();
    expect(state.keepCenterAt).toBe(centre);
  });

  it("keeps the screen when the new series' first page arrives empty", () => {
    const feed = new ChartFeed();
    seed(feed);
    feed.takeBars({
      type: "bars", op: "replace",
      time: [], closeTime: [], open: [], high: [], low: [], close: [], volume: [],
      hasMoreBefore: true, limitReached: false, windowRows: 0,
    });
    const state = { backfilling: false, keepCenterAt: centre };
    const fetchOlder = vi.fn();
    const { host, view } = makeHost({ state, fetchOlder });

    const batch = createPendingFeedBatch();
    batch.replace = true;
    flushFeedBatch(host, batch, null);

    expect(view.setBars).not.toHaveBeenCalled();
    expect(fetchOlder).not.toHaveBeenCalled();
    expect(state.keepCenterAt).toBe(centre);
  });

  it("applies the deferred window when the source has no history back to the place", () => {
    const feed = new ChartFeed();
    seed(feed);
    replaceBars(feed, newest5m, false);  // the source has nothing older: the request answers loaded=0
    const centerOn = vi.fn(() => true);
    const build = vi.fn();
    const state = {
      chartId: "c1",
      disposed: false,
      keepCenterAt: centre as number | null,
      document: doc("5m"),
      barsSeries: `${INSTRUMENT}:1h`,
      barsTimeframe: "1h",
      view: { centerOn },
      build: (resetAfterBuild?: boolean, centerOverride?: number | null) => build(resetAfterBuild, centerOverride),
    };

    (ChartBinding.prototype as unknown as { settleKeepCenter(range?: HistoryRange, failed?: boolean): void })
      .settleKeepCenter.call(state, { to: centre }, false);

    // The view never took the new window, so it is rebuilt now, centred on the earliest bar it has (build clamps it).
    expect(build).toHaveBeenCalledWith(false, centre);
    expect(centerOn).not.toHaveBeenCalled();
    expect(state.keepCenterAt).toBeNull();
  });

  it("holds a window split across stream frames until the whole window is on the feed", () => {
    const feed = new ChartFeed();
    seed(feed);
    const all = Array.from({ length: 20 }, (_, index) => 1_000_000 + index * 300_000);
    // The backend sent a window too large for one frame: replace of the first rows (windowRows = 20), appends later.
    feed.takeBars(barsPiece(all.slice(0, 10), "replace", all.length));
    const state = { backfilling: false, keepCenterAt: null as number | null };
    const { host, view } = makeHost({ state, barsSeries: `${INSTRUMENT}:5m`, barsTimeframe: "5m" });
    const fake = {
      chartId: "c1", disposed: false, flushQueued: 1,
      pending: createPendingFeedBatch(), pendingDocument: null, flushHost: host,
    };
    const flush = (ChartBinding.prototype as unknown as { flushFeed(): void }).flushFeed;
    fake.pending.replace = true;

    expect(feed.completeWindow).toBe(false);
    expect(flushFeedBatch(host, fake.pending, null)).toBe(false);
    (flush as () => void).call(fake);
    expect(view.setBars).not.toHaveBeenCalled();
    // The frame was not consumed: it flushes again with the rest of the window.
    expect(fake.pending.replace).toBe(true);

    feed.takeBars(barsPiece(all.slice(10), "append"));
    expect(feed.completeWindow).toBe(true);
    (flush as () => void).call(fake);

    expect(view.setBars).toHaveBeenCalledTimes(1);
    expect((view.setBars.mock.calls[0][0] as { time: number[] }).time).toHaveLength(all.length);
  });

  it("still centres immediately when the place to keep is inside the new window", () => {
    const feed = new ChartFeed();
    seed(feed);
    replaceBars(feed, [1_000, centre, ...newest5m], true);
    const state = { backfilling: false, keepCenterAt: centre };
    const fetchOlder = vi.fn();
    const { host, view } = makeHost({ state, fetchOlder });

    const batch = createPendingFeedBatch();
    batch.replace = true;
    flushFeedBatch(host, batch, null);

    expect(view.setBars).toHaveBeenCalledTimes(1);
    expect(view.centerOn).toHaveBeenCalledWith(centre, false);
    expect(fetchOlder).not.toHaveBeenCalled();
    expect(host.barsTimeframe).toBe("5m");
  });
});
