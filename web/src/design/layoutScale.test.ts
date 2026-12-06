import { describe, expect, it } from "vitest";
import { applyLayoutScale, clampLayoutScale, DEFAULT_LAYOUT_SCALE, layoutScale, MAX_LAYOUT_SCALE, MIN_LAYOUT_SCALE } from "./layoutScale";

describe("layout scale", () => {
  it("keeps a whole percentage inside the declared range", () => {
    expect(clampLayoutScale(100)).toBe(100);
    expect(clampLayoutScale(112.4)).toBe(112);
    expect(clampLayoutScale(MIN_LAYOUT_SCALE - 10)).toBe(MIN_LAYOUT_SCALE);
    expect(clampLayoutScale(MAX_LAYOUT_SCALE + 10)).toBe(MAX_LAYOUT_SCALE);
  });

  it("reads anything not a finite number as the standard size", () => {
    expect(clampLayoutScale(undefined)).toBe(DEFAULT_LAYOUT_SCALE);
    expect(clampLayoutScale(null)).toBe(DEFAULT_LAYOUT_SCALE);
    expect(clampLayoutScale("125")).toBe(DEFAULT_LAYOUT_SCALE);
    expect(clampLayoutScale(Number.NaN)).toBe(DEFAULT_LAYOUT_SCALE);
  });

  it("applies the bounded value and remembers it (no document in this environment)", () => {
    expect(applyLayoutScale(133)).toBe(133);
    expect(layoutScale()).toBe(133);
    expect(applyLayoutScale(999)).toBe(MAX_LAYOUT_SCALE);
    expect(layoutScale()).toBe(MAX_LAYOUT_SCALE);
    expect(applyLayoutScale(DEFAULT_LAYOUT_SCALE)).toBe(DEFAULT_LAYOUT_SCALE);
  });
});
