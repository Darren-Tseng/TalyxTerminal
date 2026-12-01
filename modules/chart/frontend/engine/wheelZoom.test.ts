import { describe, expect, it } from "vitest";

import { clampWheelZoom, wheelZoomFactor } from "./wheelZoom";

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
