import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { productGroups } from "./SearchBox";

type Venue = Parameters<typeof productGroups>[0][number];
type Instrument = Venue["instruments"][number];

const instrument = (marketType: Instrument["marketType"], symbol: string) =>
  ({ symbol, displaySymbol: symbol, marketType }) as unknown as Instrument;

/** One exchange group of the window's empty-query list: a failed group carries a problem and no instruments. */
const venue = (venueId: string, products: Instrument["marketType"][], problem: Venue["problem"] = null) =>
  ({ venueId, venueName: venueId, volume: null, problem,
     instruments: products.map((marketType, index) => instrument(marketType, `${venueId}-${index}`)) }) as unknown as Venue;

const source = readFileSync(new URL("./SearchBox.tsx", import.meta.url), "utf8");

describe("the search window's exchange groups", () => {
  it("shows the venue's spot pairs and perpetuals when no product is chosen", () => {
    const groups = [venue("binance", ["spot", "swap"]), venue("okx", ["spot"])];
    expect(productGroups(groups, "")).toBe(groups);
    expect(productGroups(groups, "").map(group => group.instruments.length)).toEqual([2, 1]);
  });

  it("keeps only the chosen product's instruments and drops a group left with none", () => {
    const groups = [venue("binance", ["spot", "swap", "swap"]), venue("okx", ["spot"])];
    const swaps = productGroups(groups, "swap");
    expect(swaps.map(group => group.venueId)).toEqual(["binance"]);
    expect(swaps[0]!.instruments.map(item => item.marketType)).toEqual(["swap", "swap"]);
    expect(productGroups(groups, "spot").map(group => group.venueId)).toEqual(["binance", "okx"]);
    // No venue lists a dated future here: choosing Futures empties the window instead of leaving headers with
    // nothing under them.
    expect(productGroups(groups, "future")).toEqual([]);
  });

  it("keeps a failed exchange's problem visible even when no instrument matches", () => {
    const failed = venue("bybit", [], { code: "source_unavailable", message: "no answer" } as Venue["problem"]);
    expect(productGroups([failed], "swap")).toEqual([failed]);
  });

  it("shows the exchange sections even when no row can be listed, with a message and a retry", () => {
    // The empty window is a list of sections, never a blank area under the filters: an exchange still warming or
    // failed has its header and its own message, and the window offers Retry.
    expect(source).toContain("const groupsShown = !query.trim() && shown.length > 0");
    expect(source).toContain("(rows.length > 0 || groupsShown)");
    expect(source).toContain("nothingLoaded");
    expect(source).toContain('t("Nothing here")');
    expect(source).toContain("t(\"Couldn't load\")");
  });

  it("drops the groups and results and asks again when the data channel changes", () => {
    expect(source).toContain('subscribe("platform.settings.changes"');
    expect(source).toContain('includes("dataChannel")');
    expect(source).toContain("setChannelVersion(value => value + 1)");
    // Both requests are keyed on the channel version, so a change re-runs them.
    expect(source).toContain("[cryptoView, retry, channelVersion]");
    expect(source).toContain("retry, channelVersion, props.markets");
    expect(source).toContain("setBrowse(null); setBrowseError(null); setResults([]); setStates([])");
  });
});
