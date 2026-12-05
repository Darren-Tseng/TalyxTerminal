import { describe, expect, it } from "vitest";
import {
  DEFAULT_POSITION_SETTINGS, drawingDefaults, factoryDrawingDefaults, hasDrawingDefaults,
  savedDrawingDefaults, withDrawingDefaults, withoutDrawingDefaults,
} from "./defaults";
import { OVERLAY_TOOL_REGISTRY } from "./registry";

describe("the drawing tools' factory look and the look the user last settled on", () => {
  it("keeps the factory values in front-end constants, not in the template collection", () => {
    expect(factoryDrawingDefaults("long_position")).toEqual({ style: {}, settings: DEFAULT_POSITION_SETTINGS });
    expect(factoryDrawingDefaults("short_position").settings).toEqual(DEFAULT_POSITION_SETTINGS);
    expect(factoryDrawingDefaults("trendline")).toEqual({ style: {}, settings: {} });
    // Every tool has a look, so a new drawing never needs to special-case a missing entry.
    expect(Object.keys(drawingDefaults())).toEqual(expect.arrayContaining(OVERLAY_TOOL_REGISTRY.map(tool => tool.id)));
  });

  it("reads the document's saved look defensively", () => {
    expect(savedDrawingDefaults(undefined)).toEqual({});
    expect(savedDrawingDefaults({ drawingDefaults: "junk" })).toEqual({});
    expect(savedDrawingDefaults({ drawingDefaults: { trendline: "junk", hline: null } })).toEqual({});
    expect(savedDrawingDefaults({ drawingDefaults: { trendline: { style: { color: "#f00" } } } }))
      .toEqual({ trendline: { style: { color: "#f00" } } });
    expect(savedDrawingDefaults({ drawingDefaults: [{ style: {} }] })).toEqual({});
  });

  it("puts the saved look over the factory values and keeps the untouched factory keys", () => {
    const merged = drawingDefaults({ drawingDefaults: { long_position: { style: { color: "#00ff00" }, settings: { textPosition: "left" } } } });
    expect(merged.long_position.style).toEqual({ color: "#00ff00" });
    // showBorder and showCost were not customized, so the factory values still stand.
    expect(merged.long_position.settings).toEqual({ ...DEFAULT_POSITION_SETTINGS, textPosition: "left" });
    expect(merged.trendline).toEqual({ style: {}, settings: {} });
    // A tool saved by a newer front end is kept even when this build does not know it.
    expect(drawingDefaults({ drawingDefaults: { future_tool: { settings: { compact: true } } } }).future_tool)
      .toEqual({ style: {}, settings: { compact: true } });
  });

  it("records and forgets one tool's look without touching the others", () => {
    const start = { drawingDefaults: { trendline: { style: { color: "#f00" } } } };
    const recorded = withDrawingDefaults(start, "hline", { style: { lineWidth: 3 }, settings: { showPriceLabels: true } });
    expect(recorded.hline).toEqual({ style: { lineWidth: 3 }, settings: { showPriceLabels: true } });
    expect(recorded.trendline).toEqual({ style: { color: "#f00" } });
    expect(hasDrawingDefaults({ drawingDefaults: recorded }, "hline")).toBe(true);
    const restored = withoutDrawingDefaults({ drawingDefaults: recorded }, "hline");
    expect(hasDrawingDefaults({ drawingDefaults: restored }, "hline")).toBe(false);
    expect(restored.trendline).toEqual({ style: { color: "#f00" } });
    // The helpers copy: cancelling a dialog cannot mutate the look already remembered.
    const look = withoutDrawingDefaults({ drawingDefaults: recorded }, "hline");
    (look.trendline!.style as { color?: string }).color = "#0f0";
    expect(recorded.trendline!.style!.color).toBe("#f00");
  });
});
