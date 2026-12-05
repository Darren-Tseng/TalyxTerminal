import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import type { ModuleContext } from "@talyx/sdk";
import { ChartFeed } from "../feed";
import { store, type ChartEntry } from "../store";
import type { ChartState } from "../wire";
import { DrawingSettings } from "./DrawingSettings";

/** The dialog is a Radix portal, so a server render only proves it builds (the portal body needs a DOM): a broken
    selector, a missing import or an unreadable display would throw here, which is what these cases guard. */
function seed(drawing: Record<string, unknown>, display: Record<string, unknown>) {
  const chart = {
    chartId: "c1",
    revision: 1,
    drawingGroup: "g",
    canUndo: false,
    canRedo: false,
    document: {
      id: "c1",
      instrument: { instrumentId: "okx:BTC/USDT", displaySymbol: "BTCUSDT", venueId: "okx" },
      series: { seriesId: "s1", timeframe: "1h" },
      chartType: "candles",
      projection: {},
      panes: [{ id: "price", height: 3, collapsed: false }],
      indicators: [],
      drawings: { g: [drawing] },
      comparisons: [],
      display,
      layers: [],
    },
  } as unknown as ChartState;
  store.setState({
    charts: {
      c1: {
        chart, feed: new ChartFeed(), status: null, indicatorErrors: {}, replay: null, error: null,
        hover: null, pricePointer: null, selectedDrawing: null, focus: null, exchangeZone: "UTC",
        atStart: false, autoScale: true,
      } as ChartEntry,
    },
  });
}

const position = {
  id: "d1", tool: "long_position", points: [{ time: 1_000, price: 100 }, { time: 1_000, price: 120 }, { time: 1_000, price: 90 }],
  paneId: "price", text: null, style: {}, settings: { textPosition: "left", showBorder: false }, visibility: {}, locked: false, visible: true,
};

afterEach(() => {
  store.setState({ charts: {}, overlays: {} });
});

describe("DrawingSettings", () => {
  it("builds for a position drawing and reads its saved look", () => {
    seed(position, { drawingDefaults: { long_position: { style: { color: "#ff0000" }, settings: { showCost: false } } } });
    expect(() => renderToStaticMarkup(createElement(DrawingSettings, {
      ctx: {} as ModuleContext, panelId: "p1", chartId: "c1", drawingId: "d1",
    }))).not.toThrow();
  });

  it("survives a display whose drawingDefaults is not readable", () => {
    seed(position, { drawingDefaults: "junk" });
    expect(() => renderToStaticMarkup(createElement(DrawingSettings, {
      ctx: {} as ModuleContext, panelId: "p1", chartId: "c1", drawingId: "d1",
    }))).not.toThrow();
  });
});
