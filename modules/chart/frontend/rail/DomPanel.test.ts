/* Frontend unit tests for DOM ladder tick-multiple grouping (WS-34): price binning, merge-before-truncate,
   grouped quote summary, persisted display.domStep validation and display precision. */
import { describe, expect, it } from "vitest";
import {
  buildLadderRows,
  DEFAULT_DOM_STEP,
  DOM_STEP_PRESETS,
  domDisplayPrecision,
  domPriceStep,
  domStepDecimals,
  domStepOf,
  domStepPatch,
  isPresetDomStep,
  MAX_DOM_STEP,
  parseCustomDomStep,
  parseDomStep,
  summarizeLadder,
} from "./DomPanel";

const ASKS: [number, number][] = [[101, 4], [103, 6], [102, 5]];
const BIDS: [number, number][] = [[98, 7], [100, 3], [99, 5]];

describe("DOM ladder tick-multiple grouping", () => {
  it("keeps the default (no step) behavior unchanged for the existing ladder", () => {
    const asks = buildLadderRows(ASKS, "ask");
    expect(asks.best).toBe(101);
    expect(asks.rows.map(r => r.price)).toEqual([103, 102, 101]);
    expect(asks.rows.map(r => r.qty)).toEqual([6, 5, 4]);
    expect(asks.rows.map(r => r.cum)).toEqual([15, 9, 4]);
    expect(asks.total).toBe(15);
    expect(asks.rows[0].pct).toBeCloseTo(100, 10);
    expect(asks.rows[1].pct).toBeCloseTo((5 / 6) * 100, 10);

    const bids = buildLadderRows(BIDS, "bid");
    expect(bids.best).toBe(100);
    expect(bids.rows.map(r => r.price)).toEqual([100, 99, 98]);
    expect(bids.rows.map(r => r.cum)).toEqual([3, 8, 15]);
    expect(bids.total).toBe(15);
    // Missing / malformed steps fall back to the same ungrouped ladder.
    expect(buildLadderRows(ASKS, "ask", 20, null)).toEqual(asks);
    expect(buildLadderRows(ASKS, "ask", 20, 0)).toEqual(asks);
    expect(buildLadderRows(ASKS, "ask", 20, -1)).toEqual(asks);
    expect(buildLadderRows(ASKS, "ask", 20, Number.NaN)).toEqual(asks);
  });

  it("step = 1 tick matches the ungrouped ladder", () => {
    expect(domPriceStep(1, 1)).toBe(1);
    const groupedAsks = buildLadderRows(ASKS, "ask", 20, domPriceStep(1, 1));
    const groupedBids = buildLadderRows(BIDS, "bid", 20, domPriceStep(1, 1));
    expect(groupedAsks).toEqual(buildLadderRows(ASKS, "ask"));
    expect(groupedBids).toEqual(buildLadderRows(BIDS, "bid"));

    // 1x on a 0.01 tick is the tick itself: on-grid levels keep their exact prices and rows.
    const centLevels: [number, number][] = [[101.01, 4], [101.03, 6], [101.02, 5]];
    expect(domPriceStep(0.01, 1)).toBe(0.01);
    expect(buildLadderRows(centLevels, "ask", 20, domPriceStep(0.01, 1))).toEqual(buildLadderRows(centLevels, "ask"));
  });

  it("rounds bids down (floor) and asks up (ceil) to the step, including exact and float boundaries", () => {
    // Asks: 100.5 stays 100.5, 101.0 stays 101.0, 101.0001 rounds up to 101.5.
    const asks = buildLadderRows([[100.5, 3], [101.0, 1], [101.0001, 2]], "ask", 20, 0.5);
    expect(asks.rows.map(r => r.price)).toEqual([101.5, 101, 100.5]);
    expect(asks.rows.map(r => r.qty)).toEqual([2, 1, 3]);
    expect(asks.rows.map(r => r.cum)).toEqual([6, 4, 3]);
    expect(asks.best).toBe(100.5);
    expect(asks.total).toBe(6);

    // Bids: 101.0 stays 101.0, 100.9999 floors to 100.5 and merges with 100.5.
    const bids = buildLadderRows([[100.5, 3], [101.0, 1], [100.9999, 2]], "bid", 20, 0.5);
    expect(bids.rows.map(r => r.price)).toEqual([101, 100.5]);
    expect(bids.rows.map(r => r.qty)).toEqual([1, 5]);
    expect(bids.rows.map(r => r.cum)).toEqual([1, 6]);
    expect(bids.best).toBe(101);
    expect(bids.total).toBe(6);

    // Decimal grids: binary noise in price / step must not push a level into the next bin.
    for (const price of [100.1, 100.2, 100.3, 100.4, 100.6, 100.7, 100.8, 100.9]) {
      expect(buildLadderRows([[price, 1]], "bid", 20, 0.1).rows[0].price).toBe(price);
      expect(buildLadderRows([[price, 1]], "ask", 20, 0.1).rows[0].price).toBe(price);
    }
  });

  it("merges every level in the same bin and accumulates / shares from the merged rows", () => {
    const bids = buildLadderRows([[100.9, 2], [100.6, 3], [100.1, 4]], "bid", 20, 0.5);
    expect(bids.rows.map(r => r.price)).toEqual([100.5, 100]);
    expect(bids.rows.map(r => r.qty)).toEqual([5, 4]);
    expect(bids.rows.map(r => r.cum)).toEqual([5, 9]);
    expect(bids.rows.map(r => r.pct)).toEqual([100, 80]);
    expect(bids.total).toBe(9);
    expect(bids.best).toBe(100.5);

    const asks = buildLadderRows([[100.1, 2], [100.4, 3], [100.6, 4], [100.9, 5]], "ask", 20, 0.5);
    expect(asks.rows.map(r => r.price)).toEqual([101, 100.5]);
    expect(asks.rows.map(r => r.qty)).toEqual([9, 5]);
    expect(asks.rows.map(r => r.cum)).toEqual([14, 5]);
    expect(asks.rows[0].pct).toBe(100);
    expect(asks.rows[1].pct).toBeCloseTo((5 / 9) * 100, 10);
    expect(asks.total).toBe(14);
    expect(asks.best).toBe(100.5);
  });

  it("merges all levels into bins before truncating to maxLevels", () => {
    // Three ask bins, visible rows = 2: the best bin (100.5) must carry both 100.1 and 100.4 quantities.
    const asks = buildLadderRows([[100.1, 2], [100.4, 3], [100.6, 4], [101.1, 6]], "ask", 2, 0.5);
    expect(asks.best).toBe(100.5);
    expect(asks.rows.map(r => r.price)).toEqual([101, 100.5]);
    expect(asks.rows.map(r => r.qty)).toEqual([4, 5]);
    expect(asks.rows.map(r => r.cum)).toEqual([9, 5]);
    expect(asks.total).toBe(9);

    // Truncated bids: the two nearest bins (101.5 with 6, 101.0 with 4) survive; the merged 100.5 bin is hidden.
    const bids = buildLadderRows([[101.6, 6], [101.4, 4], [100.9, 3], [100.6, 2]], "bid", 2, 0.5);
    expect(bids.best).toBe(101.5);
    expect(bids.rows.map(r => r.price)).toEqual([101.5, 101]);
    expect(bids.rows.map(r => r.qty)).toEqual([6, 4]);
    expect(bids.rows.map(r => r.cum)).toEqual([6, 10]);
    expect(bids.total).toBe(10);
  });

  it("supports custom multipliers and cleans their step decimals", () => {
    expect(domPriceStep(0.01, 7)).toBe(0.07);
    expect(domPriceStep(0.05, 25)).toBe(1.25);
    expect(domPriceStep(0.001, 50)).toBe(0.05);
    expect(domPriceStep(0.05, 2)).toBe(0.1);
    expect(domPriceStep(0.05, 3)).toBe(0.15);
    expect(domStepDecimals(domPriceStep(0.01, 7))).toBe(2);
    expect(domStepDecimals(domPriceStep(0.05, 25))).toBe(2);
    expect(domStepDecimals(domPriceStep(0.001, 50))).toBe(2);
    expect(domStepDecimals(domPriceStep(0.05, 2))).toBe(1);
    expect(domStepDecimals(0.15000000000000002)).toBe(2);

    // 7x a 0.01 tick = 0.07 step: 100.01 and 100.03 merge into the 100.03 bin (1430 * 0.07 = 100.1 for 100.08).
    const asks = buildLadderRows([[100.01, 1], [100.03, 2], [100.08, 3]], "ask", 20, domPriceStep(0.01, 7));
    expect(asks.rows.map(r => r.price)).toEqual([100.1, 100.03]);
    expect(asks.rows.map(r => r.qty)).toEqual([3, 3]);
    expect(asks.rows.map(r => r.cum)).toEqual([6, 3]);
    expect(asks.best).toBe(100.03);
    expect(asks.total).toBe(6);

    expect(parseCustomDomStep("7")).toBe(7);
    expect(parseCustomDomStep(" 25 ")).toBe(25);
    expect(parseCustomDomStep("1000")).toBe(1000);
    for (const text of ["", "  ", "0", "-3", "1.5", "1001", "abc", "1e3", "0x10"]) {
      expect(parseCustomDomStep(text)).toBeNull();
    }
  });

  it("handles decimal ticks 0.01 and 0.05 with 2x/5x multiples", () => {
    // 0.01 tick x5 = 0.05 step on asks: 101.01 and 101.02 merge at 101.05; 101.06 clears to 101.10.
    const asks = buildLadderRows([[101.01, 2], [101.02, 3], [101.06, 4]], "ask", 20, domPriceStep(0.01, 5));
    expect(asks.rows.map(r => r.price)).toEqual([101.1, 101.05]);
    expect(asks.rows.map(r => r.qty)).toEqual([4, 5]);
    expect(asks.rows.map(r => r.cum)).toEqual([9, 5]);
    expect(asks.best).toBe(101.05);
    expect(asks.total).toBe(9);

    // 0.05 tick x2 = 0.1 step on bids: 100.48 and 100.40 both floor to 100.4; 100.52 floors to 100.5.
    const bids = buildLadderRows([[100.52, 2], [100.48, 3], [100.4, 4]], "bid", 20, domPriceStep(0.05, 2));
    expect(bids.rows.map(r => r.price)).toEqual([100.5, 100.4]);
    expect(bids.rows.map(r => r.qty)).toEqual([2, 7]);
    expect(bids.rows.map(r => r.cum)).toEqual([2, 9]);
    expect(bids.best).toBe(100.5);
    expect(bids.total).toBe(9);

    // 0.05 tick x2 = 0.1 step on asks: 101.02 and 101.08 both ceil to 101.1.
    const mergedAsks = buildLadderRows([[101.02, 1], [101.08, 2]], "ask", 20, domPriceStep(0.05, 2));
    expect(mergedAsks.rows.map(r => r.price)).toEqual([101.1]);
    expect(mergedAsks.rows.map(r => r.qty)).toEqual([3]);
    expect(mergedAsks.total).toBe(3);
  });

  it("shows max(shownFormat precision, step decimals)", () => {
    const shown = { precision: 2, minMove: 0.01 };
    expect(domDisplayPrecision(shown, null, domPriceStep(0.01, 5))).toBe(2);
    expect(domDisplayPrecision({ precision: 2, minMove: 0.001 }, null, domPriceStep(0.001, 2))).toBe(3);
    expect(domDisplayPrecision({ precision: 2, minMove: 0.001 }, 0, domPriceStep(0.001, 2))).toBe(3);
    expect(domDisplayPrecision({ precision: 2, minMove: 0.001 }, 5, domPriceStep(0.001, 2))).toBe(5);
    expect(domDisplayPrecision(shown, null, null)).toBe(2);
    expect(domDisplayPrecision(shown, 4, domPriceStep(0.01, 1))).toBe(4);
    expect(domDisplayPrecision({ precision: 1, minMove: 0.05 }, null, domPriceStep(0.05, 25))).toBe(2);
    expect(domStepDecimals(0.0005)).toBe(4);
    expect(domStepDecimals(1e-7)).toBe(7);
    expect(domStepDecimals(1000)).toBe(0);
    expect(domStepDecimals(null)).toBe(0);
    expect(domStepDecimals(0)).toBe(0);
  });

  it("reads and writes display.domStep with 1..1000 integer validation", () => {
    expect(DEFAULT_DOM_STEP).toBe(1);
    expect(DOM_STEP_PRESETS).toEqual([1, 2, 5, 10, 20, 50]);
    expect(MAX_DOM_STEP).toBe(1000);
    for (const value of [1, 2, 5, 10, 20, 50, 1000, 3, 999]) {
      expect(parseDomStep(value)).toBe(value);
      expect(isPresetDomStep(value)).toBe((DOM_STEP_PRESETS as readonly number[]).includes(value));
    }
    for (const raw of [undefined, null, 0, -1, 1.5, 1001, Number.NaN, Number.POSITIVE_INFINITY, "5", {}, []]) {
      expect(parseDomStep(raw)).toBe(1);
    }

    expect(domStepOf(undefined)).toBe(1);
    expect(domStepOf(null)).toBe(1);
    expect(domStepOf({})).toBe(1);
    expect(domStepOf({ domStep: null })).toBe(1);
    expect(domStepOf({ domStep: 7 })).toBe(7);
    expect(domStepOf({ domStep: 50 })).toBe(50);
    expect(domStepOf({ domStep: 1001 })).toBe(1);
    expect(domStepOf({ domStep: 2.5 })).toBe(1);
    expect(domStepOf({ domStep: "20" as unknown as number })).toBe(1);

    // 1x clears the key; other multipliers persist their integer.
    expect(domStepPatch(1)).toEqual({ domStep: null });
    expect(domStepPatch(2)).toEqual({ domStep: 2 });
    expect(domStepPatch(7)).toEqual({ domStep: 7 });
    expect(domStepPatch(50)).toEqual({ domStep: 50 });
    expect(domStepPatch(1000)).toEqual({ domStep: 1000 });
    expect(domStepPatch(0)).toEqual({ domStep: null });
    expect(domStepPatch(1001)).toEqual({ domStep: null });
    expect(domStepPatch(1.5)).toEqual({ domStep: null });

    expect(domPriceStep(0, 5)).toBeNull();
    expect(domPriceStep(-0.01, 2)).toBeNull();
    expect(domPriceStep(Number.NaN, 2)).toBeNull();
    expect(domPriceStep(undefined, 2)).toBeNull();
    expect(domPriceStep(null, 2)).toBeNull();
    expect(domPriceStep(0.01, 0)).toBe(0.01);
  });

  it("computes mid, spread and pressure from the grouped best bid / ask and totals", () => {
    // Raw best ask 101.02 and best bid 100.98 have a 0.04 spread around mid 101;
    // with 0.05 tick x2 (0.1 step) the grouped bests are 101.1 and 100.9: spread 0.2, same mid.
    const rawAsks = buildLadderRows([[101.02, 6], [101.05, 9]], "ask");
    const rawBids = buildLadderRows([[100.98, 2], [100.96, 3]], "bid");
    expect(rawAsks.best).toBe(101.02);
    expect(rawBids.best).toBe(100.98);
    expect(summarizeLadder(rawAsks, rawBids).spread).toBeCloseTo(0.04, 10);
    expect(summarizeLadder(rawAsks, rawBids).midDisplay).toBeCloseTo(101, 10);

    const step = domPriceStep(0.05, 2);
    const groupedAsks = buildLadderRows([[101.02, 6], [101.05, 9]], "ask", 20, step);
    const groupedBids = buildLadderRows([[100.98, 2], [100.96, 3]], "bid", 20, step);
    expect(groupedAsks.best).toBe(101.1);
    expect(groupedBids.best).toBe(100.9);
    expect(groupedAsks.total).toBe(15);
    expect(groupedBids.total).toBe(5);
    const summary = summarizeLadder(groupedAsks, groupedBids);
    expect(summary.midDisplay).toBeCloseTo(101, 10);
    expect(summary.spread).toBeCloseTo(0.2, 10);
    expect(summary.spreadPct).toBeCloseTo((0.2 / 101) * 100, 8);
    expect(summary.bidShare).toBeCloseTo(25, 10);
  });

  it("handles empty books and unusable spreads in the summary", () => {
    const emptyAsks = buildLadderRows([], "ask", 20, 0.5);
    const emptyBids = buildLadderRows([], "bid", 20, 0.5);
    expect(emptyAsks).toEqual({ rows: [], total: 0, best: null });
    expect(summarizeLadder(emptyAsks, emptyBids)).toEqual({
      midDisplay: null, spread: null, spreadPct: null, bidShare: 50,
    });

    // Inverted book (best bid above best ask): no spread, but mid stays the average of the two bests.
    const inverted = summarizeLadder(buildLadderRows([[100, 1]], "ask"), buildLadderRows([[101, 1]], "bid"));
    expect(inverted.midDisplay).toBe(100.5);
    expect(inverted.spread).toBeNull();
    expect(inverted.spreadPct).toBeNull();
    expect(inverted.bidShare).toBe(50);

    // Only one side present: mid follows that side, spread and pressure read empty/neutral.
    const asksOnly = summarizeLadder(buildLadderRows([[101, 3]], "ask"), emptyBids);
    expect(asksOnly.midDisplay).toBe(101);
    expect(asksOnly.spread).toBeNull();
    expect(asksOnly.spreadPct).toBeNull();
    expect(asksOnly.bidShare).toBe(0);
  });
});
