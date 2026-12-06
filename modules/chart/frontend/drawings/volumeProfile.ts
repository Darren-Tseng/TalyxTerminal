/* Volume by price for the Volume Profile drawing tool: the volume of the bars inside the drawing's time range, spread
   over price bins by each bar's range and split into up volume (close >= open) and down volume (close < open), the point
   of control (the fullest bin) and the value area (the bins around it holding the configured share of the range's
   volume). Pure, like the backend's Fixed Range Volume Profile, on the chart's own bars (never pixels or indexes). */
import { tokenValue } from "@talyx/sdk";
import type { GeometryBar as Bar } from "./types";
import type { OverlayPoint, OverlaySettings } from "./types";

export const DEFAULT_VOLUME_PROFILE_BINS = 24;
export const DEFAULT_VOLUME_PROFILE_VALUE_AREA = 70;
export const DEFAULT_VOLUME_PROFILE_OPACITY = 0.62;
/** The upstream Fixed Range Volume Profile colours, as the nearest drawing-palette tokens: up volume, down volume
    and the point of control. Resolved once through the design tokens, so a module keeps no colour literals. */
export const DEFAULT_VOLUME_PROFILE_UP_COLOR = tokenValue("--tx-user-palette-11");
export const DEFAULT_VOLUME_PROFILE_DOWN_COLOR = tokenValue("--tx-user-palette-7");
export const DEFAULT_VOLUME_PROFILE_POC_COLOR = tokenValue("--tx-user-palette-5");
export const MIN_VOLUME_PROFILE_BINS = 1;
/** A defensive ceiling, not a declared limit: the row size has no upper bound, but a typed-in absurd number must not
    make the canvas walk millions of rows every frame. */
export const MAX_VOLUME_PROFILE_BINS = 10_000;
export const MIN_VOLUME_PROFILE_VALUE_AREA = 1;
export const MAX_VOLUME_PROFILE_VALUE_AREA = 100;
/** Rows outside the value area fade to this share of the histogram opacity, as upstream draws them lighter. */
export const VALUE_AREA_DIM_FACTOR = 0.55;

export interface VolumeProfileSettings {
  /** Price bins the range's volume is spread over. */
  bins: number;
  /** Share of the range's volume the value area holds, in percent. */
  valueAreaPercent: number;
}

/** The drawing's settings, bounded to what a profile can use; defaults match the volume profile indicators. */
export function volumeProfileSettings(settings?: OverlaySettings): VolumeProfileSettings {
  const configuredBins = settings?.volumeProfileBins;
  const bins = configuredBins === undefined || !Number.isFinite(configuredBins)
    ? DEFAULT_VOLUME_PROFILE_BINS
    : Math.round(configuredBins);
  const configuredArea = settings?.volumeProfileValueArea;
  const valueAreaPercent = configuredArea === undefined || !Number.isFinite(configuredArea)
    ? DEFAULT_VOLUME_PROFILE_VALUE_AREA
    : configuredArea;
  return {
    // Bounded to at least one row and to the defensive ceiling; anything between is what the user asked for.
    bins: Math.min(MAX_VOLUME_PROFILE_BINS, Math.max(MIN_VOLUME_PROFILE_BINS, bins)),
    valueAreaPercent: Math.min(MAX_VOLUME_PROFILE_VALUE_AREA, Math.max(MIN_VOLUME_PROFILE_VALUE_AREA, valueAreaPercent)),
  };
}

export interface VolumeProfileBin {
  /** The bin's lower and upper price; the last bin ends at the range's highest high. */
  low: number;
  high: number;
  /** The bin's total volume, and the part of it from up bars and from down bars. */
  volume: number;
  upVolume: number;
  downVolume: number;
}

export interface VolumeProfile {
  bottom: number;
  step: number;
  bins: VolumeProfileBin[];
  /** Index of the fullest bin, and its price (the middle of that bin). */
  pocIndex: number;
  pocPrice: number;
  peakVolume: number;
  totalVolume: number;
  /** The bins the value area spans, both ends inclusive. */
  valueAreaFrom: number;
  valueAreaTo: number;
  valueAreaLow: number;
  valueAreaHigh: number;
  valueAreaVolume: number;
}

function finiteVolume(bar: Bar): number {
  return bar.volume == null || !Number.isFinite(bar.volume) || bar.volume < 0 ? 0 : bar.volume;
}

/** The profile of the range between the drawing's two times; null when no bar or no volume falls inside it. */
export function buildVolumeProfile(points: readonly OverlayPoint[], bars: readonly Bar[], settings?: OverlaySettings): VolumeProfile | null {
  const start = points[0]?.timestamp ?? 0, end = points[1]?.timestamp ?? start;
  const from = Math.min(start, end), to = Math.max(start, end);
  const ranged = bars.filter(bar =>
    bar.time >= from && bar.time <= to && Number.isFinite(bar.high) && Number.isFinite(bar.low));
  if (ranged.length === 0) return null;
  let bottom = Number.POSITIVE_INFINITY, top = Number.NEGATIVE_INFINITY;
  for (const bar of ranged) {
    bottom = Math.min(bottom, bar.low);
    top = Math.max(top, bar.high);
  }
  if (!Number.isFinite(bottom) || !Number.isFinite(top)) return null;
  const { bins: rows, valueAreaPercent } = volumeProfileSettings(settings);
  const step = top > bottom ? (top - bottom) / rows : 1;
  const up = new Array<number>(rows).fill(0);
  const down = new Array<number>(rows).fill(0);
  const edge = (index: number) => bottom + index * step;
  for (const bar of ranged) {
    const volume = finiteVolume(bar);
    if (volume <= 0) continue;
    const low = bar.low, high = bar.high, span = high - low;
    const first = Math.min(rows - 1, Math.max(0, Math.floor((low - bottom) / step)));
    const last = Math.min(rows - 1, Math.max(0, Math.floor((high - bottom) / step)));
    // The upstream profile's split: a bar's whole volume is up volume when it closed at or above its open.
    const side = bar.close >= bar.open ? up : down;
    if (span <= 0) {
      side[first] += volume;
      continue;
    }
    const density = volume / span;
    for (let index = first; index <= last; index += 1) {
      const overlap = Math.min(high, edge(index + 1)) - Math.max(low, edge(index));
      if (overlap > 0) side[index] += density * overlap;
    }
  }
  const volumes = up.map((value, index) => value + down[index]);
  const totalVolume = volumes.reduce((sum, value) => sum + value, 0);
  if (!(totalVolume > 0)) return null;
  let pocIndex = 0;
  for (let index = 1; index < rows; index += 1) if (volumes[index] > volumes[pocIndex]) pocIndex = index;
  // The value area grows from the point of control towards the fuller neighbour, as the backend indicators do.
  const target = totalVolume * valueAreaPercent / 100;
  let valueAreaFrom = pocIndex, valueAreaTo = pocIndex, inside = volumes[pocIndex];
  while (inside < target && (valueAreaFrom > 0 || valueAreaTo < rows - 1)) {
    const below = valueAreaFrom > 0 ? volumes[valueAreaFrom - 1] : -1;
    const above = valueAreaTo < rows - 1 ? volumes[valueAreaTo + 1] : -1;
    if (above >= below) {
      valueAreaTo += 1;
      inside += above;
    } else {
      valueAreaFrom -= 1;
      inside += below;
    }
  }
  const price = (row: number) => bottom + row * step;
  return {
    bottom,
    step,
    bins: volumes.map((volume, index) => ({ low: price(index), high: price(index + 1), volume, upVolume: up[index], downVolume: down[index] })),
    pocIndex,
    pocPrice: price(pocIndex + 0.5),
    peakVolume: volumes[pocIndex],
    totalVolume,
    valueAreaFrom,
    valueAreaTo,
    valueAreaLow: price(valueAreaFrom),
    valueAreaHigh: price(valueAreaTo + 1),
    valueAreaVolume: volumes.slice(valueAreaFrom, valueAreaTo + 1).reduce((sum, value) => sum + value, 0),
  };
}

/** The point of control's price for the range between the drawing's two times; null when no bar with volume falls inside
    it. The drawing controller and layer call this to keep a profile's two anchors on its POC line. */
export function volumeProfilePocPrice(points: readonly OverlayPoint[], bars: readonly Bar[], settings?: OverlaySettings): number | null {
  return buildVolumeProfile(points, bars, settings)?.pocPrice ?? null;
}
