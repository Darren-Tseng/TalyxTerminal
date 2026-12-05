/* The magnet's decision without a chart or the DOM: a drawing point snaps to the nearest of a bar's open, high, low or
   close when that price is within the magnet's own distance (pixels) of the pointer, and stays where the pointer is
   otherwise. The controller and the hover preview both read it, so the distances can be tested on their own. */

export type Magnet = "off" | "weak" | "strong";

/** The longest magnet reach a setting may hold, in pixels (Chart settings › Magnet). */
export const MAX_MAGNET_RANGE = 500;

/** A magnet range as it is stored: a whole number of pixels from 0 to 500; NaN and infinity are refused (null). */
export function clampMagnetRange(value: number): number | null {
  return Number.isFinite(value) ? Math.min(MAX_MAGNET_RANGE, Math.max(0, Math.round(value))) : null;
}

/** How far a magnet reaches in pixels: weak its own range, strong the larger of the two (the settings clamp strong to at
    least weak), off nowhere. */
export function magnetRange(magnet: Magnet, weakRange: number, strongRange: number): number {
  if (magnet === "off") return 0;
  return magnet === "strong" ? Math.max(weakRange, strongRange) : weakRange;
}

/** `price` moved to the nearest of `values` (a bar's open, high, low and close) whose place is within `range` pixels of
    the pointer's `y`, or `price` itself when none is near enough (a zero range snaps nowhere, which is how off and Shift
    behave). `yOf` says where a price sits on the pane; a price it cannot place is skipped. Ties keep the caller's order. */
export function magnetTarget(price: number, values: readonly number[], y: number, yOf: (price: number) => number | null, range: number): number {
  if (!(range > 0)) return price;
  let best = price, distance = Infinity;
  for (const value of values) {
    const at = yOf(value);
    if (at === null) continue;
    const gap = Math.abs(at - y);
    if (gap < distance) { distance = gap; best = value; }
  }
  return distance <= range ? best : price;
}
