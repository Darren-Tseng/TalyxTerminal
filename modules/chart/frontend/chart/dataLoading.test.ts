import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModuleContext } from "@talyx/sdk";
import { fetchOlderHistory, forwardChartHistory, historyWatermarkAlign, historyWatermarkText, nextBackfillBars, type HistoryHost } from "./bindingHistory";
import { ChartFeed } from "../feed";
import { clearDataLoading, setDataLoading, store, upsertAlert, type ChartEntry } from "../store";
import type { Alert, ChartDocument, ChartState } from "../wire";

function seedChart(seriesId = "s1") {
  const feed = new ChartFeed();
  feed.takeBars({
    type: "bars", op: "replace",
    time: [1_000, 2_000], closeTime: [2_000, 3_000],
    open: [10, 11], high: [12, 13], low: [9, 10], close: [11, 12], volume: [100, 200],
    hasMoreBefore: true, limitReached: false, windowRows: 2,
  });
  const doc = {
    id: "c1",
    instrument: { instrumentId: "binance:BTCUSDT", displaySymbol: "BTCUSDT", venueId: "binance", calendarId: "24_7" },
    series: { seriesId, instrumentId: "binance:BTCUSDT", timeframe: "1h" },
    chartType: "candles",
    projection: {},
    panes: [{ id: "price", height: 3, collapsed: false }],
    indicators: [],
    drawings: {},
    comparisons: [],
    display: {},
    layers: [],
  } as unknown as ChartDocument;
  const chart: ChartState = {
    chartId: "c1", revision: 1, drawingGroup: "g", canUndo: false, canRedo: false, document: doc,
  };
  store.setState({
    charts: {
      c1: {
        chart, feed, status: null, indicatorErrors: {}, replay: null, error: null,
        hover: null, pricePointer: null, selectedDrawing: null, focus: null, exchangeZone: "UTC",
        atStart: false, autoScale: true, footprintDegraded: null, heatmapState: null, domBook: null, dataLoading: null,
      } as ChartEntry,
    },
  });
  return { feed, doc };
}

afterEach(() => {
  store.setState({ charts: {}, alerts: {} });
});

describe("dataLoading lifecycle and alert revision upsert", () => {
  it("clears 'history' dataLoading even if the host unmounted/disposed mid-request, without wiping a newer series", async () => {
    const { doc } = seedChart("s1");
    let resolveFetch!: (value: unknown) => void;
    const ctx = {
      routes: {
        fetch: vi.fn(() => new Promise(resolve => {
          resolveFetch = (body: unknown) => resolve({ ok: true, status: 200, json: async () => body });
        })),
      },
    } as unknown as ModuleContext;

    const host: HistoryHost & { disposed: boolean } = {
      ctx,
      chartId: "c1",
      document: doc,
      barsSeries: "s1",
      view: null,
      disposed: false,
      backfilling: false,
      showFocus: vi.fn(),
      fetchOlder: vi.fn(),
    };

    fetchOlderHistory(host, { bars: 500 });
    expect(store.getState().charts.c1.dataLoading).toBe("history");

    // Simulate ChartCell unmount/remount while request is still in flight.
    host.disposed = true;
    resolveFetch({ loaded: false, reachedStart: false, limitReached: false });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(store.getState().charts.c1.dataLoading).toBeNull();

    // If a newer series replaced the chart before an older backfill finishes, do NOT wipe the new series' state.
    const { doc: doc2 } = seedChart("s2");
    const host2: HistoryHost & { disposed: boolean } = {
      ...host,
      document: doc2,
      barsSeries: "s2",
      disposed: false,
      backfilling: false,
    };
    fetchOlderHistory(host2, { bars: 500 });
    expect(store.getState().charts.c1.dataLoading).toBe("history");
    // Switch chart in store to s3 with its own active "history" load.
    seedChart("s3");
    setDataLoading("c1", "history");
    resolveFetch({ loaded: false, reachedStart: false, limitReached: false });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(store.getState().charts.c1.dataLoading).toBe("history");
    clearDataLoading("c1", "history");
    expect(store.getState().charts.c1.dataLoading).toBeNull();
  });

  it("grows backfill steps geometrically (half the window, 5,000..50,000)", () => {
    expect(nextBackfillBars(0)).toBe(5_000);
    expect(nextBackfillBars(10_000)).toBe(5_000);
    expect(nextBackfillBars(40_000)).toBe(20_000);
    expect(nextBackfillBars(100_000)).toBe(50_000);
    expect(nextBackfillBars(1_000_000)).toBe(50_000);
  });

  it("fetches forward only while the window has slid away from the live tail", () => {
    const { feed, doc } = seedChart("s1");
    const host: HistoryHost & { disposed: boolean } = {
      ctx: {} as ModuleContext, chartId: "c1", document: doc, barsSeries: "s1", view: null,
      disposed: false, backfilling: false, showFocus: vi.fn(), fetchOlder: vi.fn(),
    };
    forwardChartHistory(host);
    expect(host.fetchOlder).not.toHaveBeenCalled();
    feed.hasMoreAfter = true;
    forwardChartHistory(host);
    expect(host.fetchOlder).toHaveBeenCalledWith({ ahead: 5_000 });
  });

  it("settles a forward focus on the newest loaded bar when nothing loads (closure)", async () => {
    const { feed, doc } = seedChart("s1");
    (store.getState().charts.c1 as { focus: unknown }).focus = { at: 5_000 };
    feed.hasMoreAfter = true;
    const centerOn = vi.fn(() => true);
    const ctx = {
      routes: { fetch: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ loaded: 0, reachedStart: false, limitReached: false, hasMoreAfter: true }) })) },
    } as unknown as ModuleContext;
    const host: HistoryHost & { disposed: boolean } = {
      ctx, chartId: "c1", document: doc, barsSeries: "s1", view: null,
      disposed: false, backfilling: false, showFocus: vi.fn(), fetchOlder: vi.fn(),
    };
    (host as { view: unknown }).view = { centerOn, showTimes: vi.fn() };
    fetchOlderHistory(host, { after: 5_000 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(centerOn).toHaveBeenCalledWith(2_000, false);
    expect(store.getState().charts.c1.focus).toBeNull();
  });

  it("adds the no-earlier-data note to the watermark only at the far end of history", () => {
    const base = { base: "BTCUSDT, 1M", loaded: true, hasMoreBefore: false, limitReached: false };
    expect(historyWatermarkText({ ...base, from: -5 })).toContain("BTCUSDT, 1M");
    expect(historyWatermarkText({ ...base, from: -5 })).toContain("No earlier data");
    expect(historyWatermarkText({ ...base, from: 0 })).toContain("No earlier data");
    expect(historyWatermarkText({ ...base, from: 5 })).toBe("BTCUSDT, 1M");
    expect(historyWatermarkText({ ...base, hasMoreBefore: true, from: -5 })).toBe("BTCUSDT, 1M");
    expect(historyWatermarkText({ ...base, loaded: false, from: -5 })).toBe("BTCUSDT, 1M");
    expect(historyWatermarkText({ ...base, partial: true, from: -5 })).toBe("BTCUSDT, 1M");
    expect(historyWatermarkText({ ...base, limitReached: true, from: -5 })).toBe("BTCUSDT, 1M");
    expect(historyWatermarkText({ ...base, from: null })).toBe("BTCUSDT, 1M");
    expect(historyWatermarkText({ ...base, base: null, from: -5 })).toBe("No earlier data");
    expect(historyWatermarkText({ ...base, base: null, from: 5 })).toBeNull();
  });

  it("puts the watermark at the left edge only while the view is in the blank runway", () => {
    expect(historyWatermarkAlign(-5)).toBe("left");
    expect(historyWatermarkAlign(-0.2)).toBe("left");
    expect(historyWatermarkAlign(0)).toBe("center");
    expect(historyWatermarkAlign(5)).toBe("center");
    expect(historyWatermarkAlign(null)).toBe("center");
  });

  it("re-derives the watermark when a fetch settles at the start with nothing loaded", async () => {
    const { feed, doc } = seedChart("s1");
    const updateWatermark = vi.fn();
    const ctx = {
      routes: { fetch: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ loaded: 0, reachedStart: true, limitReached: false, hasMoreAfter: false }) })) },
    } as unknown as ModuleContext;
    const host: HistoryHost & { disposed: boolean } = {
      ctx, chartId: "c1", document: doc, barsSeries: "s1", view: null,
      disposed: false, backfilling: false, showFocus: vi.fn(), fetchOlder: vi.fn(), updateWatermark,
    };
    fetchOlderHistory(host, { bars: 500 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(feed.hasMoreBefore).toBe(false);
    expect(updateWatermark).toHaveBeenCalledTimes(1);
  });

  it("upserts updated alert revisions immediately without regressing newer revisions", () => {
    const a1 = { id: "a1", revision: 2 } as unknown as Alert;
    const a2 = { id: "a1", revision: 3 } as unknown as Alert;
    const stale = { id: "a1", revision: 1 } as unknown as Alert;
    upsertAlert(a1);
    expect(store.getState().alerts.a1.revision).toBe(2);
    upsertAlert(a2);
    expect(store.getState().alerts.a1.revision).toBe(3);
    upsertAlert(stale);
    expect(store.getState().alerts.a1.revision).toBe(3);
  });
});
