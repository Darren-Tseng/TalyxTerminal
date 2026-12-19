import { describe, expect, it } from "vitest";

import { buildOverlayRuntimeData } from "./geometry";
import {
  FIB_LEVEL_PRESETS,
  FIB_TIME_LEVEL_PRESETS,
  addOverlayLevel,
  fibLevelPresets,
  isFibLevelTool,
  levelAddRejection,
  levelRemoveRejection,
  normalizeLevelRatio,
  overlayLevels,
  overlayTool,
  removeOverlayLevel,
  retainLevelStyles,
  safeOverlayLevels,
  validLevelRatio,
  type OverlayType,
} from "./registry";
import type { OverlaySettings } from "./types";

const FIB_TOOLS = ["fib", "fib_extension", "fib_channel", "fib_time"] as const;
const defaults = (type: OverlayType) => [...(overlayTool(type).levels?.defaults ?? [])];
const points = [
  { timestamp: 1_000, value: 100 },
  { timestamp: 86_401_000, value: 115 },
  { timestamp: 172_801_000, value: 92 },
];

describe("Fib level editor helpers", () => {
  it("defaults: exposes the editor only for the Fibonacci family and leaves Gann/channel level tools unchanged", () => {
    for (const type of FIB_TOOLS) {
      expect(isFibLevelTool(type)).toBe(true);
      expect(safeOverlayLevels(type)).toEqual(defaults(type));
      expect(safeOverlayLevels(type, undefined)).toEqual(defaults(type));
      expect(overlayLevels(type, undefined)).toEqual(defaults(type));
    }
    expect(fibLevelPresets("fib")).toEqual(FIB_LEVEL_PRESETS);
    expect(fibLevelPresets("fib_extension")).toEqual(FIB_LEVEL_PRESETS);
    expect(fibLevelPresets("fib_channel")).toEqual(FIB_LEVEL_PRESETS);
    expect(fibLevelPresets("fib_time")).toEqual(FIB_TIME_LEVEL_PRESETS);
    // The price-ratio presets include every suggested ratio and stay inside the registry bounds.
    for (const ratio of [0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.272, 1.414, 1.618, 2, 2.618, 3.618, 4.236]) {
      expect(FIB_LEVEL_PRESETS).toContain(ratio);
    }
    for (const ratio of [...FIB_LEVEL_PRESETS, ...FIB_TIME_LEVEL_PRESETS]) {
      expect(validLevelRatio("fib", ratio)).toBe(true);
    }
    // Presets alone can rebuild any default level after it is removed.
    expect(defaults("fib").filter(level => !FIB_LEVEL_PRESETS.includes(level))).toEqual([]);
    expect(defaults("fib_extension").filter(level => !FIB_LEVEL_PRESETS.includes(level))).toEqual([]);
    expect(defaults("fib_time").filter(level => !FIB_TIME_LEVEL_PRESETS.includes(level))).toEqual([]);
    for (const type of ["gann_box", "gann_fan", "parallel_channel"] as const) {
      expect(isFibLevelTool(type)).toBe(false);
      expect(fibLevelPresets(type)).toEqual([]);
      // Other level tools keep their defaults and valid configured lists untouched.
      expect(safeOverlayLevels(type)).toEqual(defaults(type));
      const own = defaults(type);
      expect(safeOverlayLevels(type, own)).toEqual(own);
    }
  });

  it("custom: normalizes to six decimals, folds -0, inserts sorted ascending and never mutates the input", () => {
    expect(normalizeLevelRatio(0.123456789)).toBe(0.123457);
    expect(normalizeLevelRatio(1.9999994)).toBe(1.999999);
    expect(normalizeLevelRatio(1.9999996)).toBe(2);
    expect(normalizeLevelRatio(-0)).toBe(0);
    expect(Object.is(normalizeLevelRatio(-0), 0)).toBe(true);
    expect(normalizeLevelRatio(Number.NaN)).toBeNull();
    expect(normalizeLevelRatio(Number.POSITIVE_INFINITY)).toBeNull();
    expect(normalizeLevelRatio(Number.NEGATIVE_INFINITY)).toBeNull();

    const fib = defaults("fib");
    const before = [...fib];
    expect(addOverlayLevel("fib", fib, 0.123456789)).toEqual([0, 0.123457, 0.236, 0.382, 0.5, 0.618, 0.786, 1]);
    expect(fib).toEqual(before);
    expect(addOverlayLevel("fib", fib, 1.5)).toEqual([0, 0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.5]);
    expect(addOverlayLevel("fib", fib, 4.236)).toEqual([...fib, 4.236]);
    // Negative ratios are valid within the registry bounds and sort first.
    expect(addOverlayLevel("fib", fib, -0.5)).toEqual([-0.5, ...fib]);
    expect(addOverlayLevel("fib", fib, -16)).toEqual([-16, ...fib]);
    expect(addOverlayLevel("fib", fib, 16)).toEqual([...fib, 16]);
    expect(validLevelRatio("fib", -16)).toBe(true);
    expect(validLevelRatio("fib", 16)).toBe(true);
    expect(validLevelRatio("fib", 0.618)).toBe(true);
    expect(validLevelRatio("trendline", 1)).toBe(false);
  });

  it("duplicates: rejects an existing ratio, including one that collides after rounding", () => {
    const fib = defaults("fib");
    expect(levelAddRejection("fib", fib, 0.618)).toBe("duplicate");
    expect(levelAddRejection("fib", fib, 0.6180001)).toBe("duplicate");
    expect(addOverlayLevel("fib", fib, 0.618)).toBeNull();
    expect(addOverlayLevel("fib", fib, 0.6180001)).toBeNull();
    expect(addOverlayLevel("fib", fib, 0)).toBeNull();
    const withCustom = addOverlayLevel("fib", fib, 2)!;
    expect(addOverlayLevel("fib", withCustom, 2)).toBeNull();
    expect(addOverlayLevel("fib", withCustom, 2.0000004)).toBeNull();
    // A ratio that differs beyond the sixth decimal is a distinct custom level.
    expect(addOverlayLevel("fib", withCustom, 2.000001)).toEqual([...fib, 2, 2.000001]);
    // A stale persisted value that rounds to the same six-decimal ratio also counts as a duplicate.
    expect(levelAddRejection("fib", [0.6180001, 1], 0.618)).toBe("duplicate");
  });

  it("out-of-range: rejects non-finite, out-of-bounds and tools without a levels contract", () => {
    const fib = defaults("fib");
    for (const ratio of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 16.000001, -16.000001, 100]) {
      expect(levelAddRejection("fib", fib, ratio)).toBe("invalid");
      expect(addOverlayLevel("fib", fib, ratio)).toBeNull();
    }
    expect(levelAddRejection("trendline", [], 1)).toBe("unsupported");
    expect(addOverlayLevel("trendline", [], 1)).toBeNull();
    // A stale or invalid configured list is rejected rather than repaired silently.
    expect(levelAddRejection("fib", [], 0.5)).toBe("invalid");
    expect(levelAddRejection("fib", [0.5, 0.5], 1)).toBe("invalid");
    expect(addOverlayLevel("fib", [], 0.5)).toBeNull();
  });

  it("max count: allows the 24th level and rejects a 25th", () => {
    const almostFull = Array.from({ length: 23 }, (_, index) => index - 10); // -10..12, valid and unique
    const full = addOverlayLevel("fib", almostFull, 13)!;
    expect(full).toHaveLength(24);
    expect(full[full.length - 1]).toBe(13);
    expect(levelAddRejection("fib", full, 14)).toBe("full");
    expect(addOverlayLevel("fib", full, 14)).toBeNull();
    expect(levelAddRejection("fib", full, 13)).toBe("duplicate");
    expect(levelAddRejection("fib", full, 4.236)).toBe("full");
  });

  it("min count: removing keeps at least one level and removes only the requested ratio", () => {
    expect(levelRemoveRejection("fib", [0.5], 0.5)).toBe("minimum");
    expect(removeOverlayLevel("fib", [0.5], 0.5)).toBeNull();
    expect(removeOverlayLevel("fib", [0.5, 1], 0.5)).toEqual([1]);
    expect(removeOverlayLevel("fib", [0.5, 1], 1)).toEqual([0.5]);
    expect(levelRemoveRejection("fib", [0.5, 1], 0.618)).toBe("missing");
    expect(removeOverlayLevel("fib", [0.5, 1], 0.618)).toBeNull();
    expect(levelRemoveRejection("trendline", [], 1)).toBe("unsupported");
    expect(removeOverlayLevel("trendline", [], 1)).toBeNull();

    const fib = defaults("fib");
    const before = [...fib];
    const removed = removeOverlayLevel("fib", fib, 0.618)!;
    expect(removed).toEqual([0, 0.236, 0.382, 0.5, 0.786, 1]);
    expect(removeOverlayLevel("fib", removed, 0.618)).toBeNull();
    expect(fib).toEqual(before);
  });

  it("reset: dropping settings.levels restores the registry defaults on the wire and in geometry", () => {
    const fib = defaults("fib");
    let edited = addOverlayLevel("fib", fib, 2.5)!;
    edited = removeOverlayLevel("fib", edited, 0.5)!;
    expect(edited).toEqual([0, 0.236, 0.382, 0.618, 0.786, 1, 2.5]);
    expect(overlayLevels("fib", edited)).toEqual(edited);

    // Reset writes `levels: undefined`; JSON drops the key, so the backend replaces settings without it.
    const settings: OverlaySettings = {
      levels: edited,
      levelStyles: [{ value: 0.618, visible: false }, { value: 2.5, color: "#fff" }],
    };
    const reset: OverlaySettings = { ...settings, levels: undefined };
    expect("levels" in reset).toBe(true);
    const wire = JSON.parse(JSON.stringify(reset)) as OverlaySettings;
    expect("levels" in wire).toBe(false);
    expect(overlayLevels("fib", wire.levels)).toEqual(fib);
    expect(safeOverlayLevels("fib", wire.levels)).toEqual(fib);

    // Geometry renders the registry defaults again after reset; the custom 2.5 level is gone.
    const runtime = buildOverlayRuntimeData("fib", points.slice(0, 2), [], undefined, wire);
    expect(runtime.levels).toEqual(fib);
    expect(runtime.readout?.values.ratios).toBe(fib.join(","));
    expect(runtime.readout?.values.ratios).not.toContain("2.5");
  });

  it("guards invalid persisted levels in the editor without widening the strict contract", () => {
    const fib = defaults("fib");
    for (const invalid of [[], [0.5, 0.5], [0.5, 17], [Number.NaN], "bad", null] as unknown[]) {
      expect(safeOverlayLevels("fib", invalid)).toEqual(fib);
    }
    expect(safeOverlayLevels("fib", [0.25, 0.75])).toEqual([0.25, 0.75]);
    expect(safeOverlayLevels("trendline", [1])).toEqual([]);
    // Geometry still validates strictly through overlayLevels (contract unchanged).
    expect(() => overlayLevels("fib", [])).toThrow("invalid registry-bounded levels");
    expect(() => overlayLevels("fib", [0.5, 0.5])).toThrow("invalid registry-bounded levels");
    expect(() => overlayLevels("fib", [17])).toThrow("invalid registry-bounded levels");
    expect(() => overlayLevels("trendline", [1])).toThrow("does not support configurable levels");
  });

  it("cleans per-level styles when a level is removed or levels reset", () => {
    const fib = defaults("fib");
    const styles = [
      { value: 0, visible: false },
      { value: 0.618, color: "#f00" },
      { value: 2.5, color: "#0f0" },
    ];
    const withCustom = addOverlayLevel("fib", fib, 2.5)!;
    const afterRemove = removeOverlayLevel("fib", withCustom, 0.618)!;
    expect(retainLevelStyles(styles, afterRemove)).toEqual([
      { value: 0, visible: false },
      { value: 2.5, color: "#0f0" },
    ]);
    // Reset keeps styles on registry-default levels and drops orphaned custom-level styles.
    expect(retainLevelStyles(styles, fib)).toEqual([
      { value: 0, visible: false },
      { value: 0.618, color: "#f00" },
    ]);
    expect(retainLevelStyles(undefined, fib)).toBeUndefined();
    expect(retainLevelStyles(styles, removeOverlayLevel("fib", [0.5, 1], 0.5)!)).toEqual([]);
  });
});
