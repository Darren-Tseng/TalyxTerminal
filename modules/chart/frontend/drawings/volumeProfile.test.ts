import { describe, expect, it } from "vitest";

import { buildOverlayGeometry, buildOverlayRuntimeData } from "./geometry";
import {
  buildVolumeProfile,
  DEFAULT_VOLUME_PROFILE_BINS,
  DEFAULT_VOLUME_PROFILE_OPACITY,
  DEFAULT_VOLUME_PROFILE_VALUE_AREA,
  MAX_VOLUME_PROFILE_BINS,
  volumeProfileSettings,
} from "./volumeProfile";
import type { GeometryBar } from "./types";

const points = [{ timestamp: 0, value: 100 }, { timestamp: 1000, value: 104 }];

function bar(time: number, low: number, high: number, volume: number | null): GeometryBar {
  return { time, open: low, high, low, close: high, volume };
}

describe("Volume Profile drawing", () => {
  const bars = [
    bar(100, 100, 101, 10),
    bar(200, 101, 102, 30),
    bar(300, 102, 103, 20),
    bar(400, 103, 104, 5),
  ];

  it("puts the point of control in the fullest price bin", () => {
    const profile = buildVolumeProfile(points, bars, { volumeProfileBins: 4 })!;
    expect(profile).not.toBeNull();
    expect(profile.bins.map((bin) => bin.volume)).toEqual([10, 30, 20, 5]);
    expect(profile.pocIndex).toBe(1);
    expect(profile.pocPrice).toBeCloseTo(101.5, 6);
    expect(profile.peakVolume).toBe(30);
    expect(profile.totalVolume).toBeCloseTo(65, 6);
  });

  it("grows the value area from the point of control to the fuller neighbour until it holds the configured share", () => {
    const profile = buildVolumeProfile(points, bars, { volumeProfileBins: 4, volumeProfileValueArea: 70 })!;
    // 30, then 20 above (the fuller neighbour): 50 of 65 is 76.9%, so the far bins (10 and 5) stay outside.
    expect(profile.valueAreaFrom).toBe(1);
    expect(profile.valueAreaTo).toBe(2);
    expect(profile.valueAreaLow).toBeCloseTo(101, 6);
    expect(profile.valueAreaHigh).toBeCloseTo(103, 6);
    expect(profile.valueAreaVolume).toBeCloseTo(50, 6);

    const whole = buildVolumeProfile(points, bars, { volumeProfileBins: 4, volumeProfileValueArea: 100 })!;
    expect([whole.valueAreaFrom, whole.valueAreaTo]).toEqual([0, 3]);
    expect(whole.valueAreaVolume).toBeCloseTo(whole.totalVolume, 6);
  });

  it("spreads a bar's volume over the bins its range covers and puts a bar with no range in its own bin", () => {
    const profile = buildVolumeProfile([{ timestamp: 0, value: 100 }, { timestamp: 2000, value: 100 }], [
      bar(1000, 100, 104, 40),
      bar(1500, 102, 102, 10),
    ], { volumeProfileBins: 4 })!;
    expect(profile.bins.map((bin) => bin.volume)).toEqual([10, 10, 20, 10]);
    expect(profile.totalVolume).toBeCloseTo(50, 6);
    expect(profile.bins[3].high).toBeCloseTo(104, 6);
  });

  it("has no profile without bars or without volume inside the range", () => {
    expect(buildVolumeProfile(points, [], undefined)).toBeNull();
    expect(buildVolumeProfile(points, [bar(5000, 100, 104, 10)], undefined)).toBeNull();
    expect(buildVolumeProfile(points, [bar(100, 100, 104, null), bar(200, 100, 104, 0)], undefined)).toBeNull();
  });

  it("bounds the bins and the value area to what a profile can use", () => {
    expect(volumeProfileSettings()).toEqual({ bins: DEFAULT_VOLUME_PROFILE_BINS, valueAreaPercent: DEFAULT_VOLUME_PROFILE_VALUE_AREA });
    expect(volumeProfileSettings({ volumeProfileBins: 0, volumeProfileValueArea: 0 })).toEqual({ bins: 1, valueAreaPercent: 1 });
    // The row size has no declared limit: only the defensive ceiling and "at least one row" bound it.
    expect(volumeProfileSettings({ volumeProfileBins: 500, volumeProfileValueArea: 500 }).bins).toBe(500);
    expect(volumeProfileSettings({ volumeProfileBins: 500, volumeProfileValueArea: 500 }).valueAreaPercent).toBe(100);
    expect(volumeProfileSettings({ volumeProfileBins: MAX_VOLUME_PROFILE_BINS + 1 }).bins).toBe(MAX_VOLUME_PROFILE_BINS);
    expect(volumeProfileSettings({ volumeProfileBins: 7.6, volumeProfileValueArea: 70.5 }).bins).toBe(8);
  });

  it("spreads the volume over 250 rows instead of stopping at the old 100-row cap", () => {
    const profile = buildVolumeProfile([{ timestamp: 0, value: 100 }, { timestamp: 1000, value: 104 }], [
      bar(500, 100, 104, 40),
    ], { volumeProfileBins: 250 })!;
    expect(profile.bins).toHaveLength(250);
    expect(profile.step).toBeCloseTo(4 / 250, 12);
    expect(profile.bins[0].low).toBeCloseTo(100, 9);
    expect(profile.bins[249].high).toBeCloseTo(104, 9);
    // Spreading 40 over 250 rows keeps the same volume; only the rows get thinner.
    expect(profile.bins.reduce((sum, bin) => sum + bin.volume, 0)).toBeCloseTo(40, 6);
    expect(profile.totalVolume).toBeCloseTo(40, 6);
  });

  it("reads out the point of control and draws the histogram and the value area through the pane's projection", () => {
    const runtime = buildOverlayRuntimeData("volume_profile", points, bars, undefined, { volumeProfileBins: 4 });
    expect(runtime.readout).toMatchObject({ kind: "volume_profile" });
    expect(runtime.readout?.values.poc).toBeCloseTo(101.5, 6);
    expect(runtime.readout?.values.valueAreaPercent).toBeCloseTo(76.92, 1);
    const profile = runtime.volumeProfile!;
    const figures = buildOverlayGeometry("volume_profile", [{ x: 10, y: 80 }, { x: 110, y: 30 }], { width: 200, height: 150 }, {
      ...runtime,
      projectedVolumeProfile: {
        bins: profile.bins.map((bin) => ({ low: bin.low, high: bin.high, top: 120, bottom: 100 })),
        poc: 110, valueAreaTop: 118, valueAreaBottom: 102,
      },
    });
    const bins = figures.filter((figure) => figure.key?.startsWith("bin:"));
    expect(bins).toHaveLength(4);
    expect(Math.max(...bins.map((figure) => Number((figure.attrs as { width: number }).width)))).toBeCloseTo(70, 6);
    expect(figures.find((figure) => figure.key === "value-area")?.attrs).toMatchObject({ x: 10, y: 102, width: 100, height: 16 });
    expect(figures.find((figure) => figure.key === "poc")?.attrs.coordinates).toEqual([{ x: 10, y: 110 }, { x: 110, y: 110 }]);
    expect(figures.find((figure) => figure.key === "poc-label")?.attrs).toMatchObject({ x: 110, align: "right" });
  });

  it("takes the histogram opacity from its setting, then the drawing style, then the default", () => {
    const runtime = buildOverlayRuntimeData("volume_profile", points, bars, undefined, { volumeProfileBins: 4 });
    const binOpacities = (settingsStyle: { fillOpacity?: number }) => {
      const figures = buildOverlayGeometry(
        "volume_profile",
        [{ x: 10, y: 80 }, { x: 110, y: 30 }],
        { width: 200, height: 150 },
        { ...runtime, style: settingsStyle },
      ).filter((figure) => figure.key?.startsWith("bin:"));
      return [...new Set(figures.map((figure) => (figure.styles as { opacity: number }).opacity))];
    };
    expect(binOpacities({})).toEqual([DEFAULT_VOLUME_PROFILE_OPACITY]);
    expect(binOpacities({ fillOpacity: 0.25 })).toEqual([0.25]);

    const own = buildOverlayRuntimeData("volume_profile", points, bars, undefined,
      { volumeProfileBins: 4, volumeProfileOpacity: 0.9 });
    const figures = buildOverlayGeometry("volume_profile", [{ x: 10, y: 80 }, { x: 110, y: 30 }],
      { width: 200, height: 150 }, { ...own, style: { fillOpacity: 0.25 } }).filter((figure) => figure.key?.startsWith("bin:"));
    expect([...new Set(figures.map((figure) => (figure.styles as { opacity: number }).opacity))]).toEqual([0.9]);
  });

  it("draws without the drawing layer's projection by placing prices between the anchors", () => {
    const runtime = buildOverlayRuntimeData("volume_profile", points, bars, undefined, { volumeProfileBins: 4 });
    const figures = buildOverlayGeometry("volume_profile", [{ x: 10, y: 80 }, { x: 110, y: 30 }], { width: 200, height: 150 }, runtime);
    expect(figures.length).toBeGreaterThan(0);
    expect(figures.every((figure) => figure.type.length > 0 && figure.attrs)).toBe(true);
  });
});
