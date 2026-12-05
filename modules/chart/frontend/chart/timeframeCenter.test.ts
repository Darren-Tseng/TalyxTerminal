/* Chart settings › Keep the visible centre when the timeframe changes: the setting's decision, the anchor it reads, and
   the flush that puts the view back on the new timeframe's bars (a symbol change still resets to the newest bar). */
import { describe, expect, it, vi } from "vitest";
import type { ChartView } from "../engine/ChartView";
import { ChartFeed } from "../feed";
import { keepsCenterOnTimeframe, visibleCenterTime } from "./timeframeCenter";
import { createPendingFeedBatch, flushFeedBatch, recordFeedEvent, type FeedFlushHost } from "./bindingStream";
import { store } from "../store";
import type { ChartDocument, ChartState } from "../wire";

const BTC = "okx:BTC/USDT";

function documentWith(options: { timeframe?: string; seriesId?: string; chartType?: string; instrumentId?: string; display?: Record<string, unknown> } = {}): ChartDocument {
  const timeframe = options.timeframe ?? "1m";
  const instrumentId = options.instrumentId ?? BTC;
  return {
    id: "chart-keep-center",
    instrument: { instrumentId, calendarId: "24_7", assetClass: "crypto" },
    series: { seriesId: options.seriesId ?? `series-${instrumentId}-${timeframe}`, instrumentId, timeframe },
    chartType: options.chartType ?? "candles",
    projection: { source: "close", reversalBoxes: 2, lineCount: 3 },
    panes: [{ id: "price", height: 3, collapsed: false }],
    indicators: [],
    comparisons: [],
    drawings: {},
    layers: [],
    display: options.display ?? {},
  } as unknown as ChartDocument;
}

function stateOf(chartId: string, document: ChartDocument): ChartState {
  return { chartId, revision: 2, document, drawingGroup: "g", canUndo: false, canRedo: false };
}

function barsItem(times: number[]) {
  return {
    type: "bars", op: "replace", replay: false,
    time: times, closeTime: times.map(time => time + 60_000),
    open: times.map(() => 100), high: times.map(() => 101), low: times.map(() => 99), close: times.map(() => 100),
    volume: times.map(() => 1), hasMoreBefore: false, limitReached: false, boxSize: null,
  } as never;
}

/** A chart entry whose feed already holds bars: the flush reads them for the replace. */
function seedChart(chartId: string): ChartFeed {
  const feed = new ChartFeed();
  feed.takeBars(barsItem([1_000, 2_000, 3_000]));
  store.setState(state => ({
    charts: {
      ...state.charts,
      [chartId]: {
        chart: null, status: null, indicatorErrors: {}, replay: null, error: null, feed, hover: null,
        pricePointer: null, selectedDrawing: null, focus: null, exchangeZone: "UTC", atStart: false, autoScale: true,
        footprintDegraded: null, heatmapState: null, domBook: null,
      },
    },
  }));
  return feed;
}

function fakeView(range: { from: number; to: number } | null = { from: 2, to: 10 }) {
  const view = {
    setFormat: vi.fn(), setBars: vi.fn(), resetView: vi.fn(), centerOn: vi.fn(() => true),
    visibleRange: () => range,
    timeMap: { toTime: (logical: number) => 1_000 * logical },
  };
  return view as unknown as ChartView & typeof view;
}

function hostFor(params: {
  chartId: string; view: ChartView; document: ChartDocument;
  barsSeries: string; barsTimeframe: string; barsInstrument?: string; keepCenterAt?: number | null;
}): { host: FeedFlushHost; state: { barsSeries: string; barsTimeframe: string; barsInstrument: string; barsBrick: boolean; backfilling: boolean; keepCenterAt: number | null } } {
  const state = {
    barsSeries: params.barsSeries, barsTimeframe: params.barsTimeframe, barsInstrument: params.barsInstrument ?? BTC,
    barsBrick: false, backfilling: false, keepCenterAt: params.keepCenterAt ?? null,
  };
  const series = {
    rebuildAllIndicators: vi.fn(), resetAllComparisons: vi.fn(),
    getIndicator: () => undefined, getComparison: () => undefined,
  };
  const host: FeedFlushHost = {
    chartId: params.chartId,
    get view() { return params.view; },
    get document() { return params.document; },
    futureFor: "",
    calendarAnchoredAt: null,
    get barsSeries() { return state.barsSeries; }, set barsSeries(value) { state.barsSeries = value; },
    get barsTimeframe() { return state.barsTimeframe; }, set barsTimeframe(value) { state.barsTimeframe = value; },
    get barsInstrument() { return state.barsInstrument; }, set barsInstrument(value) { state.barsInstrument = value; },
    get barsBrick() { return state.barsBrick; }, set barsBrick(value) { state.barsBrick = value; },
    get backfilling() { return state.backfilling; }, set backfilling(value) { state.backfilling = value; },
    get keepCenterAt() { return state.keepCenterAt; },
    clearKeepCenter: () => { state.keepCenterAt = null; },
    series: series as never,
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
  };
  return { host, state };
}

/** One coalesced frame of a bars replace for a document that changed series. */
function flushReplace(host: FeedFlushHost, document: ChartDocument): void {
  const batch = createPendingFeedBatch();
  recordFeedEvent(batch, { kind: "bars", replace: true });
  flushFeedBatch(host, batch, stateOf(host.chartId, document));
}

describe("keepsCenterOnTimeframe", () => {
  it("answers only for a timeframe change on the same instrument with the setting on", () => {
    const on = { keepCenterOnTimeframe: true };
    expect(keepsCenterOnTimeframe(documentWith({ timeframe: "5m", display: on }), { instrumentId: BTC, timeframe: "1m" })).toBe(true);
    expect(keepsCenterOnTimeframe(documentWith({ timeframe: "1m", display: on }), { instrumentId: BTC, timeframe: "1m" })).toBe(false);
    expect(keepsCenterOnTimeframe(documentWith({ timeframe: "5m", display: {} }), { instrumentId: BTC, timeframe: "1m" })).toBe(false);
    expect(keepsCenterOnTimeframe(documentWith({ timeframe: "5m", display: { keepCenterOnTimeframe: false } }), { instrumentId: BTC, timeframe: "1m" })).toBe(false);
    // A symbol change, the first window (no bars yet), and a series without a timeframe never use the setting.
    expect(keepsCenterOnTimeframe(documentWith({ timeframe: "5m", instrumentId: "okx:ETH/USDT", display: on }), { instrumentId: BTC, timeframe: "1m" })).toBe(false);
    expect(keepsCenterOnTimeframe(documentWith({ timeframe: "5m", display: on }), { instrumentId: BTC, timeframe: "" })).toBe(false);
    expect(keepsCenterOnTimeframe({ ...documentWith({ display: on }), series: { seriesId: "series", timeframe: null } } as ChartDocument, { instrumentId: BTC, timeframe: "1m" })).toBe(false);
    expect(keepsCenterOnTimeframe(null, { instrumentId: BTC, timeframe: "1m" })).toBe(false);
  });
});

describe("visibleCenterTime", () => {
  it("reads the time the middle of the window shows", () => {
    expect(visibleCenterTime({ visibleRange: () => ({ from: 2, to: 10 }), timeMap: { toTime: logical => 1_000 * logical } })).toBe(6_000);
    expect(visibleCenterTime({ visibleRange: () => null, timeMap: { toTime: () => 1 } })).toBeNull();
    expect(visibleCenterTime(null)).toBeNull();
  });
});

describe("flushFeedBatch keeps the visible centre on a timeframe change", () => {
  it("centres on the middle of the old window instead of resetting when the setting is on", () => {
    const chartId = "chart-keep-on";
    seedChart(chartId);
    const view = fakeView();
    const document = documentWith({ timeframe: "5m", seriesId: "series-5m", display: { keepCenterOnTimeframe: true } });
    const { host, state } = hostFor({ chartId, view, document, barsSeries: "series-1m", barsTimeframe: "1m" });
    flushReplace(host, document);
    expect(view.setBars).toHaveBeenCalledTimes(1);
    expect(view.centerOn).toHaveBeenCalledWith(6_000);
    expect(view.resetView).not.toHaveBeenCalled();
    expect(state.barsTimeframe).toBe("5m");
    expect(state.barsSeries).toBe("series-5m");
    expect(state.keepCenterAt).toBeNull();
  });

  it("keeps the place taken before the timeframe change emptied the window", () => {
    const chartId = "chart-keep-pending";
    seedChart(chartId);
    const view = fakeView(null);
    const document = documentWith({ timeframe: "5m", seriesId: "series-5m", display: { keepCenterOnTimeframe: true } });
    const { host } = hostFor({ chartId, view, document, barsSeries: "series-1m", barsTimeframe: "1m", keepCenterAt: 4_242 });
    flushReplace(host, document);
    expect(view.centerOn).toHaveBeenCalledWith(4_242);
    expect(view.resetView).not.toHaveBeenCalled();
  });

  it("keeps the place through the empty window a timeframe change sends first", () => {
    const chartId = "chart-keep-empty";
    const feed = seedChart(chartId);
    const view = fakeView(null);
    const document = documentWith({ timeframe: "5m", seriesId: "series-5m", display: { keepCenterOnTimeframe: true } });
    const { host, state } = hostFor({ chartId, view, document, barsSeries: "series-1m", barsTimeframe: "1m", keepCenterAt: 6_000 });
    // Another series empties the feed and the view at once: the place kept for the change survives that window.
    feed.reset(2);
    const empty = createPendingFeedBatch();
    recordFeedEvent(empty, { kind: "bars", replace: true });
    flushFeedBatch(host, empty, stateOf(chartId, document));
    expect(view.resetView).not.toHaveBeenCalled();
    expect(view.centerOn).not.toHaveBeenCalled();
    expect(state.barsTimeframe).toBe("1m");
    expect(state.keepCenterAt).toBe(6_000);
    // The new series' bars arrive: the view opens on the kept middle of the old window.
    feed.takeBars(barsItem([1_000, 6_000, 11_000]));
    flushReplace(host, document);
    expect(view.centerOn).toHaveBeenCalledWith(6_000);
    expect(view.resetView).not.toHaveBeenCalled();
    expect(state.barsTimeframe).toBe("5m");
    expect(state.keepCenterAt).toBeNull();
  });

  it("resets to the newest bar when the new window has no bar to centre on", () => {
    const chartId = "chart-keep-nobar";
    seedChart(chartId);
    const view = fakeView();
    vi.mocked(view.centerOn).mockReturnValue(false);
    const document = documentWith({ timeframe: "5m", seriesId: "series-5m", display: { keepCenterOnTimeframe: true } });
    const { host } = hostFor({ chartId, view, document, barsSeries: "series-1m", barsTimeframe: "1m" });
    flushReplace(host, document);
    expect(view.centerOn).toHaveBeenCalledWith(6_000);
    expect(view.resetView).toHaveBeenCalledTimes(1);
  });

  it("resets to the newest bar when the setting is off", () => {
    const chartId = "chart-keep-off";
    seedChart(chartId);
    const view = fakeView();
    const document = documentWith({ timeframe: "5m", seriesId: "series-5m" });
    const { host, state } = hostFor({ chartId, view, document, barsSeries: "series-1m", barsTimeframe: "1m" });
    flushReplace(host, document);
    expect(view.resetView).toHaveBeenCalledTimes(1);
    expect(view.centerOn).not.toHaveBeenCalled();
    expect(state.barsTimeframe).toBe("5m");
  });

  it("still resets to the newest bar on a symbol change (the timeframe stays)", () => {
    const chartId = "chart-keep-symbol";
    seedChart(chartId);
    const view = fakeView();
    const document = documentWith({ timeframe: "1m", seriesId: "series-other-1m", instrumentId: "okx:ETH/USDT", display: { keepCenterOnTimeframe: true } });
    const { host, state } = hostFor({ chartId, view, document, barsSeries: "series-1m", barsTimeframe: "1m", keepCenterAt: 9_999 });
    flushReplace(host, document);
    expect(view.resetView).toHaveBeenCalledTimes(1);
    expect(view.centerOn).not.toHaveBeenCalled();
    expect(state.keepCenterAt).toBeNull();
    expect(state.barsInstrument).toBe("okx:ETH/USDT");
  });

  it("still resets to the newest bar when the symbol and the timeframe change together", () => {
    const chartId = "chart-keep-both";
    seedChart(chartId);
    const view = fakeView();
    const document = documentWith({ timeframe: "5m", seriesId: "series-eth-5m", instrumentId: "okx:ETH/USDT", display: { keepCenterOnTimeframe: true } });
    const { host } = hostFor({ chartId, view, document, barsSeries: "series-1m", barsTimeframe: "1m", keepCenterAt: 9_999 });
    flushReplace(host, document);
    expect(view.resetView).toHaveBeenCalledTimes(1);
    expect(view.centerOn).not.toHaveBeenCalled();
  });

  it("still resets to the newest bar on a brick chart-type change", () => {
    const chartId = "chart-keep-brick";
    seedChart(chartId);
    const view = fakeView();
    const document = documentWith({ timeframe: "5m", seriesId: "series-5m", chartType: "renko", display: { keepCenterOnTimeframe: true } });
    const { host } = hostFor({ chartId, view, document, barsSeries: "series-5m", barsTimeframe: "5m" });
    flushReplace(host, document);
    expect(view.resetView).toHaveBeenCalledTimes(1);
    expect(view.centerOn).not.toHaveBeenCalled();
  });

  it("leaves a same-series window alone", () => {
    const chartId = "chart-keep-same";
    seedChart(chartId);
    const view = fakeView();
    const document = documentWith({ display: { keepCenterOnTimeframe: true } });
    const { host } = hostFor({ chartId, view, document, barsSeries: document.series.seriesId, barsTimeframe: "1m" });
    flushReplace(host, document);
    expect(view.setBars).toHaveBeenCalledTimes(1);
    expect(view.resetView).not.toHaveBeenCalled();
    expect(view.centerOn).not.toHaveBeenCalled();
  });
});
