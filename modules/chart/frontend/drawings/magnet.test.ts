import { describe, expect, it } from "vitest";

import { clampMagnetRange, MAX_MAGNET_RANGE, magnetRange, magnetTarget } from "./magnet";

/** One bar's open, high, low and close, and where each sits in the pane: y grows downward, 2 px a price unit. */
const bar = [100, 110, 90, 105];
const yOf = (price: number) => (120 - price) * 2;

describe("magnet ranges", () => {
  it("gives each magnet its own distance, strong never less than weak, and none when off", () => {
    expect(magnetRange("weak", 30, 120)).toBe(30);
    expect(magnetRange("strong", 30, 120)).toBe(120);
    // The settings clamp strong to at least weak; the snap follows the larger one even if stored values drift.
    expect(magnetRange("strong", 200, 120)).toBe(200);
    expect(magnetRange("off", 30, 120)).toBe(0);
  });
});

describe("magnet range settings", () => {
  it("keeps a typed range to whole pixels from 0 to 500 and refuses what is not a number", () => {
    expect(clampMagnetRange(30)).toBe(30);
    expect(clampMagnetRange(12.6)).toBe(13);
    expect(clampMagnetRange(-5)).toBe(0);
    expect(clampMagnetRange(MAX_MAGNET_RANGE + 400)).toBe(MAX_MAGNET_RANGE);
    expect(clampMagnetRange(Number.NaN)).toBeNull();
    expect(clampMagnetRange(Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe("magnet snapping", () => {
  it("snaps to the nearest open, high, low or close inside the range", () => {
    // The pointer is 3 px from the close (105) and 7 px from the open (100).
    expect(magnetTarget(102, bar, 33, yOf, magnetRange("weak", 30, 120))).toBe(105);
  });

  it("leaves the pointer's own price when no open, high, low or close is near enough", () => {
    // The nearest one (the close) is 3 px away: a 2 px range does not reach it.
    expect(magnetTarget(102, bar, 33, yOf, magnetRange("weak", 2, 120))).toBe(102);
  });

  it("lets a strong magnet snap where a weak one does not", () => {
    const y = 33;
    expect(magnetTarget(102, bar, y, yOf, magnetRange("weak", 2, 40))).toBe(102);
    expect(magnetTarget(102, bar, y, yOf, magnetRange("strong", 2, 40))).toBe(105);
  });

  it("never snaps when off or with Shift (the controller reads both as off), even on the price itself", () => {
    // The pointer sits exactly on the close's pixel but a range of zero still snaps nowhere.
    expect(magnetTarget(104.9, bar, yOf(105), yOf, magnetRange("off", 30, 120))).toBe(104.9);
    expect(magnetTarget(104.9, bar, yOf(105), yOf, 0)).toBe(104.9);
  });

  it("keeps the first value on a tie and skips prices the scale cannot place", () => {
    // Exactly between the open (40 px) and the close (30 px): open comes first in a bar's order.
    expect(magnetTarget(103, bar, 35, yOf, 30)).toBe(100);
    // The high has no place on the pane: the nearest placeable value wins.
    const withoutHigh = (price: number) => (price === 110 ? null : yOf(price));
    expect(magnetTarget(104.9, bar, 20, withoutHigh, 30)).toBe(105);
  });
});
