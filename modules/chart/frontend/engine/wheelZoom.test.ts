import { describe, expect, it } from "vitest";

import { anchoredRange, clampWheelZoom, wheelZoomFactor } from "./wheelZoom";

describe("wheel zoom sensitivity", () => {
  it("keeps the setting inside its declared 0.1 to 3.0 range and defaults to 0.7", () => {
    expect(clampWheelZoom(undefined)).toBe(0.7);
    expect(clampWheelZoom(Number.NaN)).toBe(0.7);
    expect(clampWheelZoom(0)).toBe(0.1);
    expect(clampWheelZoom(5)).toBe(3);
    expect(clampWheelZoom(1.5)).toBe(1.5);
  });

  it("scales only the wheel's amount: 1 is the standard speed", () => {
    expect(wheelZoomFactor(0, 0, 1)).toBe(1);
    expect(wheelZoomFactor(100, 0, 1)).toBeCloseTo(Math.exp(-100 * 0.0015), 12);
    expect(wheelZoomFactor(2, 1, 1)).toBeCloseTo(Math.exp(-2 * 0.05), 12);
  });

  it("moves the view less at 0.3, standard at 1 and more at 1.5 for the same wheel", () => {
    // The view moves by the logarithm of the factor: 0.3 zooms out less per notch than 1.5 does.
    const moved = (sensitivity: number) => Math.abs(Math.log(wheelZoomFactor(120, 0, sensitivity)));
    expect(moved(0.3)).toBeLessThan(moved(1));
    expect(moved(1)).toBeLessThan(moved(1.5));
    expect(wheelZoomFactor(120, 0, 0.3)).toBeCloseTo(Math.exp(-120 * 0.0015 * 0.3), 12);
    expect(wheelZoomFactor(120, 0, 1.5)).toBeCloseTo(Math.exp(-120 * 0.0015 * 1.5), 12);
  });

  it("reads a line deltaMode as larger steps than a pixel one, and clamps before applying", () => {
    expect(wheelZoomFactor(3, 1, 1)).toBeLessThan(wheelZoomFactor(3, 0, 1));
    expect(wheelZoomFactor(10, 0, 99)).toBeCloseTo(Math.exp(-10 * 0.0015 * 3), 12);
    expect(wheelZoomFactor(10, 0, 0.01)).toBeCloseTo(Math.exp(-10 * 0.0015 * 0.1), 12);
  });
});

describe("wheel zoom anchoring", () => {
  /** Where a logical position lands on the plot after the range is applied: from is the left edge, to the right. */
  const position = (next: { from: number; to: number }, logical: number) => (logical - next.from) / (next.to - next.from);

  it("keeps the bar under the cursor where it is when zooming in and out", () => {
    // The plot is 400 px wide and the cursor sits at 100 px: the ratio is the same for the anchor and its pixel.
    const range = { from: 0, to: 100 };
    const ratio = 0.25, anchor = range.from + ratio * (range.to - range.from);
    const zoomed = (span: number) => anchoredRange(range, anchor, ratio, span);
    for (const span of [20, 100, 300]) {
      const next = zoomed(span);
      expect(next.to - next.from).toBeCloseTo(span, 12);
      expect(position(next, anchor)).toBeCloseTo(ratio, 12);
    }
  });

  it("keeps the same pixel under the cursor through a real wheel, in both directions", () => {
    const range = { from: 500, to: 700 }, ratio = 0.8;
    const anchor = range.from + ratio * (range.to - range.from);
    const span = 200;
    const wheel = (deltaY: number) => anchoredRange(range, anchor, ratio, span / wheelZoomFactor(deltaY, 0, 1));
    const inward = wheel(-240), outward = wheel(240);
    // The wheel up zooms in (fewer bars), down zooms out (more bars), and the cursor keeps the same bar either way.
    expect(inward.to - inward.from).toBeLessThan(span);
    expect(outward.to - outward.from).toBeGreaterThan(span);
    for (const next of [inward, outward]) expect(position(next, anchor)).toBeCloseTo(ratio, 12);
  });

  it("keeps the right edge where it was when the pointer is outside the plot", () => {
    const range = { from: 500, to: 700 };
    expect(anchoredRange(range, null, 0.5, 150)).toEqual({ from: 550, to: 700 });
    expect(anchoredRange(range, null, 0.5, 50)).toEqual({ from: 650, to: 700 });
  });

  it("stops a zoom-out without an anchor at the first bar instead of running past it", () => {
    const next = anchoredRange({ from: 0, to: 2 }, null, 0, 50);
    expect(next).toEqual({ from: -0.5, to: 49.5 });
    expect(next.from).toBeGreaterThanOrEqual(-0.5);
  });
});
