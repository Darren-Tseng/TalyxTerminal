import { describe, expect, it } from "vitest";

import {
  DEFAULT_WHEEL_ZOOM,
  MAX_WHEEL_ZOOM,
  MIN_WHEEL_ZOOM,
  clampWheelZoom,
  computeWheelRange,
  wheelZoomFactor,
} from "./chartViewScale";

describe("the wheel's zoom speed setting", () => {
  it("keeps a value inside the declared range and takes the default when it is absent or not a number", () => {
    expect(clampWheelZoom(undefined)).toBe(DEFAULT_WHEEL_ZOOM);
    expect(clampWheelZoom(Number.NaN)).toBe(DEFAULT_WHEEL_ZOOM);
    expect(clampWheelZoom(0)).toBe(MIN_WHEEL_ZOOM);
    expect(clampWheelZoom(5)).toBe(MAX_WHEEL_ZOOM);
    expect(clampWheelZoom(1.5)).toBe(1.5);
  });

  it("scales one wheel event's zoom by the setting: 1 is the standard speed, 0.7 is slower", () => {
    expect(wheelZoomFactor(0, 0, 1)).toBe(1);
    expect(wheelZoomFactor(100, 0, 1)).toBeCloseTo(Math.exp(-100 * 0.0015), 12);
    expect(wheelZoomFactor(2, 1, 1)).toBeCloseTo(Math.exp(-2 * 0.05), 12);
    // A slower setting moves the range less for the same notch; a faster one more.
    const moved = (sensitivity: number) => Math.abs(Math.log(wheelZoomFactor(120, 0, sensitivity)));
    expect(moved(0.3)).toBeLessThan(moved(1));
    expect(moved(1.5)).toBeGreaterThan(moved(1));
    expect(wheelZoomFactor(120, 0, 0.3)).toBeCloseTo(Math.exp(-120 * 0.0015 * 0.3), 12);
    expect(wheelZoomFactor(120, 0, 1.5)).toBeCloseTo(Math.exp(-120 * 0.0015 * 1.5), 12);
  });

  it("clamps the sensitivity it is given, like the settings window and the backend do", () => {
    expect(wheelZoomFactor(10, 0, 99)).toBeCloseTo(Math.exp(-10 * 0.0015 * MAX_WHEEL_ZOOM), 12);
    expect(wheelZoomFactor(10, 0, 0.01)).toBeCloseTo(Math.exp(-10 * 0.0015 * MIN_WHEEL_ZOOM), 12);
  });
});

describe("computeWheelRange with the zoom speed setting", () => {
  const input = { range: { from: 0, to: 100 }, spacing: 6, width: 600, appliedBars: 200, deltaX: 0, deltaY: -120, deltaMode: 0 };
  const next = (sensitivity?: number) => computeWheelRange({ ...input, sensitivity });

  it("zooms less at 0.7 than at the standard speed, and more at 1.5", () => {
    const standard = next(1), slow = next(DEFAULT_WHEEL_ZOOM), fast = next(1.5);
    expect(standard.spacing).toBeGreaterThan(input.spacing);
    expect(slow.spacing).toBeGreaterThan(input.spacing);
    expect(slow.spacing).toBeLessThan(standard.spacing);
    expect(fast.spacing).toBeGreaterThan(standard.spacing);
  });

  it("zooms at the standard speed when the setting is left out", () => {
    expect(next(undefined)).toEqual(next(1));
  });
});

describe("the wheel zoom anchored at the pointer", () => {
  const input = { range: { from: 500, to: 700 }, spacing: 6, width: 600, appliedBars: 2000, deltaX: 0, deltaY: -120, deltaMode: 0 };
  /** The anchor's place across the new range: where the bar under the pointer landed. */
  const place = (next: { from: number; to: number }, anchor: number) => (anchor - next.from) / (next.to - next.from);
  const anchoredAt = (ratio: number) => {
    const anchor = input.range.from + ratio * (input.range.to - input.range.from);
    return { anchor, anchorRatio: ratio };
  };

  it("keeps the bar under the pointer in its place, zooming in and out", () => {
    for (const ratio of [0.15, 0.5, 0.85]) {
      const { anchor, anchorRatio } = anchoredAt(ratio);
      for (const deltaY of [-240, -120, 120, 240]) {
        const next = computeWheelRange({ ...input, deltaY, anchor, anchorRatio });
        expect(place(next, anchor)).toBeCloseTo(ratio, 9);
        expect(next.to - next.from).toBeGreaterThan(0);
      }
    }
  });

  it("keeps the pointer's place whatever the zoom speed setting is", () => {
    const { anchor, anchorRatio } = anchoredAt(0.3);
    for (const sensitivity of [DEFAULT_WHEEL_ZOOM, 1, 1.5]) {
      const next = computeWheelRange({ ...input, sensitivity, anchor, anchorRatio });
      expect(place(next, anchor)).toBeCloseTo(0.3, 9);
    }
  });

  it("keeps the right edge when the pointer is outside the plot (anchor null)", () => {
    const next = computeWheelRange({ ...input, anchor: null, anchorRatio: 0 });
    expect(next.to).toBeCloseTo(input.range.to, 9);
  });

  it("runs zooming out into the first bar rather than past it when there is no anchor", () => {
    const next = computeWheelRange({ ...input, range: { from: 0, to: 3 }, anchor: null, anchorRatio: 0, deltaY: 240 });
    expect(next.from).toBeCloseTo(0, 9);
  });
});
