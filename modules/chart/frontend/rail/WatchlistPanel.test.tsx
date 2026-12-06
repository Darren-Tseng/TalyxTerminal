/* SSR smoke: the watchlist panel renders its sections and their menus (section add/rename/delete and the '+' section picker).
   The menus themselves are portals, opened by the user, so this checks the triggers and the section headings. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TxRoot, TxToastProvider, type ModuleContext } from "@talyx/sdk";
import type { Instrument } from "@talyx/vocab";
import { WatchlistPanel } from "./WatchlistPanel";
import { store } from "../store";
import type { Section, Watchlist } from "../wire";

const instrument = (instrumentId: string): Instrument => ({ instrumentId, displaySymbol: instrumentId } as Instrument);
const section = (id: string, name: string, instruments: string[] = []): Section => ({ id, name, members: instruments.map(item => ({ instrument: instrument(item) })) });
const list = (id: string, name: string, sections: Section[]): Watchlist => ({ id, name, revision: 1, sections });

const fakeCtx = {
  actions: { call: vi.fn(() => Promise.resolve({})) },
  streams: { subscribe: vi.fn(() => Promise.resolve({ close: vi.fn() })) },
  platform: { settings: { open: vi.fn(() => Promise.resolve()) } },
} as unknown as ModuleContext;

function seed(watchlists: Record<string, Watchlist>) {
  store.setState(() => ({ watchlists }));
}

const html = () => renderToStaticMarkup(createElement(TxRoot, null, createElement(TxToastProvider, null,
  createElement(WatchlistPanel, { ctx: fakeCtx, panelId: "p-watch" }))));

describe("WatchlistPanel section menus", () => {
  const initial = store.getState();
  const origInitialState = store.getInitialState;

  beforeEach(() => {
    store.setState(initial, true);
    // SSR renders the server snapshot: read the state the test seeded.
    store.getInitialState = () => store.getState();
  });

  afterEach(() => {
    store.getInitialState = origInitialState;
    store.setState(initial, true);
  });

  it("renders every named section with its own menu and the '+' section picker on the head", () => {
    seed({ "wl-1": list("wl-1", "Mine", [section("s1", "Crypto", ["BTC"]), section("s2", "Stocks", ["AAPL", "MSFT"])]) });
    const out = html();
    expect(out).toContain("Crypto");
    expect(out).toContain("Stocks");
    // Each section has its heading (collapsible) and the menu that renames and deletes it.
    expect(out.split(`aria-label="Section"`).length - 1).toBe(2);
    expect(out).toContain(`aria-label="Add symbol"`);
    expect(out).toContain("Mine");
  });

  it("keeps a section's menu trigger inside the heading row, on the heading's own line", () => {
    seed({ "wl-1": list("wl-1", "Mine", [section("s1", "Crypto", ["BTC"])]) });
    const out = html();
    // The menu used to wrap onto a second line: the heading button filled the row and the menu went under it.
    const head = /<div class="tx-row chart-watch-section-head">([\s\S]*?)<\/div>/.exec(out);
    expect(head).not.toBeNull();
    expect(head![1]).toContain("chart-watch-section");
    expect(head![1]).toContain('aria-label="Section"');
  });

  it("hides the heading of a list's one unnamed section, which is the list itself", () => {
    seed({ "wl-1": list("wl-1", "Watchlist", [section("s1", "", ["BTC"])]) });
    expect(html()).not.toContain(`aria-label="Section"`);
  });

  it("renders an empty list with its add-symbol button", () => {
    seed({ "wl-1": list("wl-1", "Empty", [section("s1", "", [])]) });
    const out = html();
    expect(out).toContain("Empty list");
    expect(out).toContain("Add symbol");
  });
});
