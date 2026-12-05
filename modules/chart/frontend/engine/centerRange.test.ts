/* Chart settings › Keep the visible centre when the timeframe changes: the range the engine is given for a centre time.
   A time the new window does not reach must not be handed over as-is: the engine would clamp it to a nearly empty screen
   (two bars at the edge), so the window slides to the oldest bar it has instead. */
import { describe, expect, it } from "vitest";

import { centeredRange } from "./chartViewNavigation";

describe("centeredRange", () => {
  it("keeps the width and puts the time in the middle when the window reaches it", () => {
    expect(centeredRange(500, { from: 0, to: 200 })).toEqual({ from: 400, to: 600 });
    expect(centeredRange(100, { from: 0, to: 200 })).toEqual({ from: 0, to: 200 });
  });

  it("slides right to the first bar when the time is before the loaded window", () => {
    // A daily window's middle (a year back) on a minute chart whose window holds the last days only.
    expect(centeredRange(-50_000, { from: 0, to: 200 })).toEqual({ from: 0, to: 200 });
    expect(centeredRange(-10, { from: 40, to: 60 })).toEqual({ from: 0, to: 20 });
  });

  it("keeps a single-bar window on the first bar", () => {
    expect(centeredRange(-3, { from: 7, to: 7 })).toEqual({ from: 0, to: 0 });
  });

  it("leaves a centre past the last bar for the engine (its right margin keeps two bars visible)", () => {
    expect(centeredRange(10_000, { from: 9_800, to: 10_000 })).toEqual({ from: 9_900, to: 10_100 });
  });
});
