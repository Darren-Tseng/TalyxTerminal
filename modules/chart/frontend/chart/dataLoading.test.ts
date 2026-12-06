/* WS-22 #5: the non-blocking "Loading data…" hint. A background load (Market's older history, or a series switch the backend
   has not answered yet) is marked in the store and drawn as a quiet pill over a chart that keeps working; the full-screen
   "Loading chart…" stays for a chart with nothing to draw. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModuleContext } from "@talyx/sdk";
import type { Instrument } from "@talyx/vocab";
import { ChartFeed } from "../feed";
import { DEFAULT_FAVORITES, chartEntry, clearDataLoading, closeChart, commit, newPanelUi, setDataLoading, store, type ChartEntry } from "../store";
import type { ChartDocument, ChartState } from "../wire";
import { ChartCell } from "./ChartCell";
import { fetchOlderHistory, type HistoryHost } from "./bindingHistory";

const tick = () => new Promise(resolve => setTimeout(resolve));

function makeInstrument(overrides: Partial<Instrument> = {}): Instrument {
  return {
    identityVersion: 1,
    instrumentId: "vi1_okx_btc_swap",
    venueId: "okx",
    symbol: "BTC/USDT:USDT",
    displaySymbol: "BTCUSDT.P",
    marketType: "swap",
    assetClass: "crypto",
    calendarId: "24_7",
    adjustmentEligible: false,
    ...overrides,
  } as Instrument;
}

function makeDoc(overrides: Partial<ChartDocument> = {}): ChartDocument {
  const inst = overrides.instrument ?? makeInstrument();
  return {
    id: "chart-data-loading",
    instrument: inst,
    series: {
      identityVersion: 1,
      seriesId: `ser-${inst.instrumentId}-1h`,
      instrumentId: inst.instrumentId,
      capability: "ohlcv",
      timeframe: "1h",
      priceBasis: "last",
      sessionScope: "continuous",
      adjustment: "not_applicable",
      adjustmentAnchor: null,
      importId: null,
    },
    chartType: "candles",
    panes: [{ id: "price", height: 3, collapsed: false }],
    indicators: [],
    comparisons: [],
    layers: [],
    drawings: {},
    display: {},
    ...overrides,
  };
}

function makeChart(chartId: string, revision: number, doc: ChartDocument): ChartState {
  return { chartId, revision, document: doc, drawingGroup: "g", canUndo: false, canRedo: false } as unknown as ChartState;
}

function makeEntry(chart: ChartState | null, feed = new ChartFeed(), extra: Partial<ChartEntry> = {}): ChartEntry {
  return {
    chart, status: null, indicatorErrors: {}, replay: null, error: null, feed, hover: null, pricePointer: null,
    selectedDrawing: null, focus: null, exchangeZone: "UTC", atStart: false, autoScale: true,
    footprintDegraded: null, footprintLoading: false, heatmapState: null, domBook: null, dataLoading: null,
    ...extra,
  } as ChartEntry;
}

function loadedFeed(): ChartFeed {
  const feed = new ChartFeed();
  feed.takeBars({
    type: "bars", op: "replace", time: [1000], closeTime: [2000],
    open: [100], high: [102], low: [99], close: [101], volume: [50],
    hasMoreBefore: false, limitReached: false, boxSize: null,
    priceFormat: { precision: 2, minMove: 0.01 },
  });
  return feed;
}

function makeContext(): { ctx: ModuleContext; answers: (() => void)[] } {
  const answers: (() => void)[] = [];
  const ctx = {
    routes: {
      fetch: () => new Promise(resolve => answers.push(() => resolve({ ok: true, json: async () => ({ loaded: 0, reachedStart: true, limitReached: false }) }))),
    },
    actions: { call: vi.fn(() => Promise.resolve({})) },
  } as unknown as ModuleContext;
  return { ctx, answers };
}

function historyHost(chartId: string, document: ChartDocument, ctx: ModuleContext): HistoryHost {
  return {
    ctx,
    chartId,
    get document() { return document; },
    get barsSeries() { return document.series.seriesId; },
    view: null,
    disposed: false,
    backfilling: false,
    showFocus: () => {},
    fetchOlder: () => {},
  };
}

const originalInitialState = store.getInitialState;

beforeEach(() => {
  // Server rendering reads zustand's server snapshot through getInitialState: give it the seeded state.
  store.getInitialState = () => store.getState();
});

afterEach(() => {
  store.getInitialState = originalInitialState;
  store.setState({ charts: {}, layouts: {}, ui: {}, overlays: {} });
  vi.restoreAllMocks();
});

describe("background data loading state", () => {
  it("marks a history backfill in flight and clears it when Market answers", async () => {
    const chartId = "c-backfill";
    const document = makeDoc();
    const feed = loadedFeed();
    store.setState({ charts: { [chartId]: makeEntry(makeChart(chartId, 1, document), feed) } });
    const { ctx, answers } = makeContext();
    const host = historyHost(chartId, document, ctx);

    expect(chartEntry(chartId).dataLoading ?? null).toBeNull();
    fetchOlderHistory(host, { bars: 5000 });
    expect(host.backfilling).toBe(true);
    expect(chartEntry(chartId).dataLoading).toBe("history");

    answers[0]();
    await tick();
    expect(host.backfilling).toBe(false);
    expect(chartEntry(chartId).dataLoading ?? null).toBeNull();
    closeChart(chartId);
  });

  it("clears the history hint when the request fails, and keeps Market's error for the retry", async () => {
    const chartId = "c-backfill-failed";
    const document = makeDoc();
    const feed = loadedFeed();
    store.setState({ charts: { [chartId]: makeEntry(makeChart(chartId, 1, document), feed) } });
    const rejects: ((error: Error) => void)[] = [];
    const ctx = {
      routes: { fetch: () => new Promise((_resolve, reject) => rejects.push(reject)) },
      actions: { call: vi.fn(() => Promise.resolve({})) },
    } as unknown as ModuleContext;
    const host = historyHost(chartId, document, ctx);

    fetchOlderHistory(host, { to: 1_000 });
    expect(chartEntry(chartId).dataLoading).toBe("history");
    rejects[0](new Error("network unreachable"));
    await tick();
    expect(chartEntry(chartId).dataLoading ?? null).toBeNull();
    expect(chartEntry(chartId).error).toBe("network unreachable");
    closeChart(chartId);
  });

  it("a series change while a backfill is in flight takes the hint over; the stale answer does not clear it", async () => {
    const chartId = "c-backfill-stale";
    const document = makeDoc();
    const feed = loadedFeed();
    store.setState({ charts: { [chartId]: makeEntry(makeChart(chartId, 1, document), feed) } });
    const { ctx, answers } = makeContext();
    const host = historyHost(chartId, document, ctx);

    fetchOlderHistory(host, { bars: 5000 });
    // The user switches series: a new document, a fresh feed, and the series hint of the commit that follows.
    const nextDoc = makeDoc({ instrument: makeInstrument({ instrumentId: "vi1_okx_eth_swap" }) });
    store.setState({ charts: { [chartId]: makeEntry(makeChart(chartId, 2, nextDoc), new ChartFeed(), { dataLoading: "series" }) } });
    answers[0]();
    await tick();
    expect(chartEntry(chartId).dataLoading).toBe("series");
    closeChart(chartId);
  });

  it("marks a series switch as loading until the backend answers, then lets the chart's own loader take over", async () => {
    const chartId = "c-series";
    const document = makeDoc();
    store.setState({ charts: { [chartId]: makeEntry(makeChart(chartId, 1, document), loadedFeed()) } });
    const answers: (() => void)[] = [];
    const ctx = {
      routes: {
        fetch: (_path: string, init: { body: string }) => new Promise(resolve => {
          const body = JSON.parse(init.body);
          const next = makeDoc({ instrument: makeInstrument({ instrumentId: "vi1_okx_eth_swap" }) });
          answers.push(() => resolve({ ok: true, json: async () => makeChart(chartId, body.baseRevision + 1, next) }));
        }),
      },
      actions: { call: vi.fn(() => Promise.resolve({})) },
    } as unknown as ModuleContext;

    const done = commit(ctx, chartId, [{ type: "selection.set", instrumentId: "vi1_okx_eth_swap" }], "selection.symbol");
    await tick();
    expect(chartEntry(chartId).dataLoading).toBe("series");

    answers[0]();
    expect(await done).toBe(true);
    expect(chartEntry(chartId).chart!.document.instrument.instrumentId).toBe("vi1_okx_eth_swap");
    expect(chartEntry(chartId).dataLoading ?? null).toBeNull();
    closeChart(chartId);
  });

  it("does not mark ordinary changes", async () => {
    const chartId = "c-ordinary";
    const document = makeDoc();
    store.setState({ charts: { [chartId]: makeEntry(makeChart(chartId, 1, document), loadedFeed()) } });
    const answers: (() => void)[] = [];
    const ctx = {
      routes: { fetch: () => new Promise(resolve => answers.push(() => resolve({ ok: true, json: async () => makeChart(chartId, 2, document) }))) },
      actions: { call: vi.fn(() => Promise.resolve({})) },
    } as unknown as ModuleContext;

    const done = commit(ctx, chartId, [{ type: "drawing.update", id: "d", patch: { locked: true } }]);
    await tick();
    expect(chartEntry(chartId).dataLoading ?? null).toBeNull();
    answers[0]();
    expect(await done).toBe(true);
    closeChart(chartId);
  });

  it("marks an adjustment anchor switch as loading in either direction", async () => {
    const chartId = "c-anchor";
    const document = makeDoc();
    store.setState({ charts: { [chartId]: makeEntry(makeChart(chartId, 1, document), loadedFeed()) } });
    const answers: (() => void)[] = [];
    const ctx = {
      routes: { fetch: () => new Promise(resolve => answers.push(() => resolve({ ok: true, json: async () => makeChart(chartId, 2, document) }))) },
      actions: { call: vi.fn(() => Promise.resolve({})) },
    } as unknown as ModuleContext;

    // Leaving "earliest" for "latest" also loads another chain: the hint belongs on both directions.
    const done = commit(ctx, chartId, [{ type: "selection.set", adjustmentAnchor: "latest" }], "selection.anchor");
    await tick();
    expect(chartEntry(chartId).dataLoading).toBe("series");
    answers[0]();
    expect(await done).toBe(true);
    expect(chartEntry(chartId).dataLoading ?? null).toBeNull();
    closeChart(chartId);
  });

  it("a refused series switch clears the hint and keeps the error for the retry", async () => {
    const chartId = "c-series-refused";
    const document = makeDoc();
    store.setState({ charts: { [chartId]: makeEntry(makeChart(chartId, 1, document), loadedFeed()) } });
    const failing = { routes: { fetch: () => Promise.reject(new Error("revision_conflict")) }, actions: { call: vi.fn(() => Promise.resolve({})) } } as unknown as ModuleContext;

    expect(await commit(failing, chartId, [{ type: "selection.set", timeframe: "4h" }], "selection.timeframe")).toBe(false);
    expect(chartEntry(chartId).dataLoading ?? null).toBeNull();
    expect(chartEntry(chartId).error).toBe("revision_conflict");
    closeChart(chartId);
  });

  it("a hint is only cleared by its own reason", () => {
    const chartId = "c-owner";
    store.setState({ charts: { [chartId]: makeEntry(null) } });
    setDataLoading(chartId, "series");
    setDataLoading(chartId, "history");
    expect(chartEntry(chartId).dataLoading).toBe("history");
    clearDataLoading(chartId, "series");
    expect(chartEntry(chartId).dataLoading).toBe("history");
    clearDataLoading(chartId, "history");
    expect(chartEntry(chartId).dataLoading ?? null).toBeNull();
    // A closed chart takes no hint.
    closeChart(chartId);
    setDataLoading(chartId, "history");
    expect(chartEntry(chartId)).toBeUndefined();
  });
});

describe("ChartCell data-loading pill", () => {
  const fakeCtx = {
    actions: { call: vi.fn(() => Promise.resolve({})) },
    streams: { subscribe: vi.fn(() => Promise.resolve({ close: vi.fn() })) },
    platform: { settings: { open: vi.fn(() => Promise.resolve()) } },
  } as unknown as ModuleContext;

  function seed(panelId: string, chartId: string, feed: ChartFeed, extra: Partial<ChartEntry> = {}): void {
    const document = makeDoc({ id: chartId });
    store.setState(state => ({
      layouts: {
        ...state.layouts,
        [panelId]: { arrangement: "1", charts: [chartId], active: chartId, sync: { symbol: false, interval: false, crosshair: true, time: false, dateRange: false }, favorites: DEFAULT_FAVORITES },
      },
      ui: { ...state.ui, [panelId]: newPanelUi() },
      charts: { ...state.charts, [chartId]: makeEntry(makeChart(chartId, 1, document), feed, extra) },
    }));
  }

  function render(panelId: string, chartId: string): string {
    return renderToStaticMarkup(createElement(ChartCell, {
      ctx: fakeCtx, panelId, chartId, active: true, onActivate: () => {},
      events: { openDrawing: () => {}, drawingMenu: () => {}, chartMenu: () => {}, scaleMenu: () => {}, toolDone: () => {}, crosshair: () => {} },
      bindings: new Map(), onIndicatorSettings: () => {},
    }));
  }

  it("renders the quiet pill over a chart that still has bars", () => {
    seed("p-loading", "c-loading", loadedFeed(), { dataLoading: "history" });
    const html = render("p-loading", "c-loading");
    expect(html).toContain('class="chart-data-loading"');
    expect(html).toContain("Loading data…");
    expect(html).not.toContain('class="chart-loading"');
  });

  it("renders nothing when nothing is loading", () => {
    seed("p-idle", "c-idle", loadedFeed());
    const html = render("p-idle", "c-idle");
    expect(html).not.toContain("chart-data-loading");
    expect(html).not.toContain("Loading data…");
  });

  it("keeps the full-screen loader, not the pill, while the chart has no bars to draw", () => {
    seed("p-empty", "c-empty", new ChartFeed(), { dataLoading: "series" });
    const html = render("p-empty", "c-empty");
    expect(html).toContain('class="chart-loading"');
    expect(html).toContain("Loading chart…");
    expect(html).not.toContain("chart-data-loading");
  });
});
