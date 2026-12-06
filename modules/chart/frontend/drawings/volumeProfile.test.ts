import { describe, expect, it } from "vitest";

import { buildOverlayGeometry, buildOverlayRuntimeData } from "./geometry";
import {
  buildVolumeProfile,
  DEFAULT_VOLUME_PROFILE_BINS,
  DEFAULT_VOLUME_PROFILE_DOWN_COLOR,
  DEFAULT_VOLUME_PROFILE_OPACITY,
  DEFAULT_VOLUME_PROFILE_POC_COLOR,
  DEFAULT_VOLUME_PROFILE_UP_COLOR,
  DEFAULT_VOLUME_PROFILE_VALUE_AREA,
  MAX_VOLUME_PROFILE_BINS,
  VALUE_AREA_DIM_FACTOR,
  volumeProfilePocPrice,
  volumeProfileSettings,
} from "./volumeProfile";
import type { GeometryBar } from "./types";

const points = [{ timestamp: 0, value: 100 }, { timestamp: 1000, value: 104 }];

function bar(time: number, low: number, high: number, volume: number | null): GeometryBar {
  return { time, open: low, high, low, close: high, volume };
}

function downBar(time: number, low: number, high: number, volume: number): GeometryBar {
  return { time, open: high, high, low, close: low, volume };
}

const binsOf = (figures: ReturnType<typeof buildOverlayGeometry>) =>
  figures.filter((figure) => /^bin:\d+(?::down)?$/.test(figure.key ?? ""));

const opacityOf = (figure: { styles?: Record<string, unknown> } | undefined) =>
  (figure?.styles as { opacity?: number; color?: string } | undefined)?.opacity;

describe("Volume Profile drawing", () => {
  const bars = [
    bar(100, 100, 101, 10),
    bar(200, 101, 102, 30),
    bar(300, 102, 103, 20),
    bar(400, 103, 104, 5),
  ];

  it("puts the point of control in the fullest price bin and splits the volume by bar direction", () => {
    const profile = buildVolumeProfile(points, bars, { volumeProfileBins: 4 })!;
    expect(profile).not.toBeNull();
    expect(profile.bins.map((bin) => bin.volume)).toEqual([10, 30, 20, 5]);
    // Every bar here closed at its high, so all of the volume is up volume.
    expect(profile.bins.map((bin) => bin.upVolume)).toEqual([10, 30, 20, 5]);
    expect(profile.bins.map((bin) => bin.downVolume)).toEqual([0, 0, 0, 0]);
    expect(profile.pocIndex).toBe(1);
    expect(profile.pocPrice).toBeCloseTo(101.5, 6);
    expect(profile.peakVolume).toBe(30);
    expect(profile.totalVolume).toBeCloseTo(65, 6);
  });

  it("puts a down bar's volume on the down side of the same price rows", () => {
    const profile = buildVolumeProfile([{ timestamp: 0, value: 100 }, { timestamp: 1000, value: 100 }], [
      bar(100, 100, 104, 40),
      downBar(200, 100, 104, 10),
    ], { volumeProfileBins: 4 })!;
    expect(profile.bins.map((bin) => bin.upVolume)).toEqual([10, 10, 10, 10]);
    expect(profile.bins.map((bin) => bin.downVolume)).toEqual([2.5, 2.5, 2.5, 2.5]);
    expect(profile.bins.map((bin) => bin.volume)).toEqual([12.5, 12.5, 12.5, 12.5]);
    expect(profile.totalVolume).toBeCloseTo(50, 6);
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

  it("reports the point-of-control price a drawing layer and its controller can anchor the two handles to", () => {
    expect(volumeProfilePocPrice(points, bars, { volumeProfileBins: 4 })).toBeCloseTo(buildVolumeProfile(points, bars, { volumeProfileBins: 4 })!.pocPrice, 9);
    // A bar outside the drawing's time range does not move the point of control.
    const outside = [bar(50_000, 100, 200, 1_000), ...bars];
    expect(volumeProfilePocPrice(points, outside, { volumeProfileBins: 4 })).toBeCloseTo(101.5, 6);
  });

  it("has no point of control to anchor to without bars or without volume inside the range", () => {
    expect(volumeProfilePocPrice(points, [], undefined)).toBeNull();
    expect(volumeProfilePocPrice(points, [bar(5000, 100, 104, 10)], undefined)).toBeNull();
    expect(volumeProfilePocPrice(points, [bar(100, 100, 104, null), bar(200, 100, 104, 0)], undefined)).toBeNull();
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

  it("reads out the point of control and draws upstream's histogram rows and POC line through the pane's projection", () => {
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
    const rows = binsOf(figures);
    expect(rows).toHaveLength(4);
    // The histogram is 70% of the drawing's time width, and the fullest row reaches it.
    expect(Math.max(...rows.map((figure) => Number((figure.attrs as { width: number }).width)))).toBeCloseTo(70, 6);
    expect(figures.find((figure) => figure.key === "poc")?.attrs.coordinates).toEqual([{ x: 10, y: 110 }, { x: 110, y: 110 }]);
    expect((figures.find((figure) => figure.key === "poc")?.styles as { size?: number; color?: string })).toMatchObject({
      size: 2, color: DEFAULT_VOLUME_PROFILE_POC_COLOR,
    });
    // Rows inside the value area (1 and 2) keep the opacity; the rows outside it fade.
    expect(opacityOf(rows.find((figure) => figure.key === "bin:1"))).toBeCloseTo(DEFAULT_VOLUME_PROFILE_OPACITY, 6);
    expect(opacityOf(rows.find((figure) => figure.key === "bin:0"))).toBeCloseTo(DEFAULT_VOLUME_PROFILE_OPACITY * VALUE_AREA_DIM_FACTOR, 6);
    // Every row here is up volume, drawn from the range start in the up colour.
    expect((rows[0].styles as { color?: string }).color).toBe(DEFAULT_VOLUME_PROFILE_UP_COLOR);
  });

  it("draws a down segment after the up segment, in the down colour, from the range start", () => {
    const mixed = [bar(100, 100, 104, 10), downBar(200, 100, 104, 6)];
    const runtime = buildOverlayRuntimeData("volume_profile", points, mixed, undefined, { volumeProfileBins: 1 });
    const rows = binsOf(buildOverlayGeometry("volume_profile", [{ x: 10, y: 80 }, { x: 110, y: 30 }], { width: 200, height: 150 }, {
      ...runtime,
      projectedVolumeProfile: { bins: [{ low: 100, high: 104, top: 30, bottom: 80 }], poc: 55, valueAreaTop: 30, valueAreaBottom: 80 },
    }));
    expect(rows).toHaveLength(2);
    const [up, down] = rows;
    expect(up.key).toBe("bin:0");
    expect((up.attrs as { x: number }).x).toBe(10);
    expect((up.attrs as { width: number }).width).toBeCloseTo(70 * 10 / 16, 6);
    expect((up.styles as { color?: string }).color).toBe(DEFAULT_VOLUME_PROFILE_UP_COLOR);
    expect(down.key).toBe("bin:0:down");
    expect((down.attrs as { x: number }).x).toBeCloseTo(10 + 70 * 10 / 16, 6);
    expect((down.attrs as { width: number }).width).toBeCloseTo(70 * 6 / 16, 6);
    expect((down.styles as { color?: string }).color).toBe(DEFAULT_VOLUME_PROFILE_DOWN_COLOR);
  });

  it("takes the histogram opacity from its setting, then the drawing style, then the default", () => {
    const runtime = buildOverlayRuntimeData("volume_profile", points, bars, undefined, { volumeProfileBins: 4 });
    const insideOpacity = (settingsStyle: { fillOpacity?: number }, settings?: Parameters<typeof buildOverlayRuntimeData>[4]) => {
      const own = settings === undefined ? runtime : buildOverlayRuntimeData("volume_profile", points, bars, undefined, settings);
      const rows = binsOf(buildOverlayGeometry(
        "volume_profile",
        [{ x: 10, y: 80 }, { x: 110, y: 30 }],
        { width: 200, height: 150 },
        { ...own, style: settingsStyle },
      ));
      return opacityOf(rows.find((figure) => figure.key === "bin:1"));
    };
    expect(insideOpacity({})).toBeCloseTo(DEFAULT_VOLUME_PROFILE_OPACITY, 6);
    expect(insideOpacity({ fillOpacity: 0.25 })).toBeCloseTo(0.25, 6);
    expect(insideOpacity({ fillOpacity: 0.25 }, { volumeProfileBins: 4, volumeProfileOpacity: 0.9 })).toBeCloseTo(0.9, 6);
  });

  it("lets custom up, down and POC colours override the upstream defaults", () => {
    const runtime = buildOverlayRuntimeData("volume_profile", points, bars, undefined, {
      volumeProfileBins: 4,
      volumeProfileUpColor: "#00FF00",
      volumeProfileDownColor: "#FF00FF",
      volumeProfilePocColor: "#0000FF",
    });
    const figures = buildOverlayGeometry("volume_profile", [{ x: 10, y: 80 }, { x: 110, y: 30 }], { width: 200, height: 150 }, runtime);
    expect((binsOf(figures)[0].styles as { color?: string }).color).toBe("#00FF00");
    expect((figures.find((figure) => figure.key === "poc")?.styles as { color?: string }).color).toBe("#0000FF");
  });

  it("draws without the drawing layer's projection by placing prices between the anchors", () => {
    const runtime = buildOverlayRuntimeData("volume_profile", points, bars, undefined, { volumeProfileBins: 4 });
    const figures = buildOverlayGeometry("volume_profile", [{ x: 10, y: 80 }, { x: 110, y: 30 }], { width: 200, height: 150 }, runtime);
    expect(figures.length).toBeGreaterThan(0);
    expect(figures.every((figure) => figure.type.length > 0 && figure.attrs)).toBe(true);
  });
});
