import { describe, expect, it, vi } from "vitest";
import {
  buildChartOptions,
  clampWheelZoom,
  computeWheelRange,
  DEFAULT_WHEEL_ZOOM,
  leftRunwaySlots,
  MAX_WHEEL_ZOOM,
  MIN_WHEEL_ZOOM,
  type ChartViewOptions,
} from "./chartViewScale";
import { readWheelZoom, watchWheelZoom } from "../chart/wheelZoomSetting";
import type { ModuleContext } from "@talyx/sdk";

describe("pointer-anchored wheel zoom & wheelZoomSensitivity", () => {
  it("defaults sensitivity to 1.0 and clamps to [0.1, 3.0]", () => {
    expect(DEFAULT_WHEEL_ZOOM).toBe(1);
    expect(MIN_WHEEL_ZOOM).toBe(0.1);
    expect(MAX_WHEEL_ZOOM).toBe(3);
    expect(clampWheelZoom(0)).toBe(0.1);
    expect(clampWheelZoom(10)).toBe(3);
    expect(clampWheelZoom(Number.NaN)).toBe(1);
  });

  it("keeps the exact bar under the cursor stationary across standard and tightly zoomed Footprint views", () => {
    // Tightly zoomed Footprint: width=600, spacing=150 -> visibleBars=4, span=3, range=[50, 53].
    const range = { from: 50, to: 53 };
    const ratio = 0.25;
    const anchor = (range.from - 0.5) + ratio * (range.to - range.from + 1);
    const zoomed = computeWheelRange({
      range,
      spacing: 150,
      width: 600,
      appliedBars: 200,
      deltaX: 0,
      deltaY: -120,
      deltaMode: 0,
      sensitivity: 1,
      anchor,
      anchorRatio: ratio,
    });
    const recomputedAnchor = (zoomed.from - 0.5) + ratio * (zoomed.to - zoomed.from + 1);
    expect(recomputedAnchor).toBeCloseTo(anchor, 9);
    expect(zoomed.spacing).toBeGreaterThan(150);
  });

  it("clamps from >= 0 near the left edge so zooming out never fights fixLeftEdge", () => {
    const zoomed = computeWheelRange({
      range: { from: 1, to: 11 },
      spacing: 60,
      width: 660,
      appliedBars: 500,
      deltaX: 0,
      deltaY: 400,
      deltaMode: 0,
      sensitivity: 1,
      anchor: 6,
      anchorRatio: 0.5,
    });
    expect(zoomed.from).toBeGreaterThanOrEqual(0);
    expect(zoomed.to - zoomed.from).toBeGreaterThan(10);
  });

  it("scrolls and zooms into the left runway down to minFrom, never past it", () => {
    // The engine wall with fixLeftEdge off: the right edge stops at bar 1, just under one screen of runway.
    expect(leftRunwaySlots(200)).toBe(199);
    expect(leftRunwaySlots(10)).toBe(9);
    expect(leftRunwaySlots(1)).toBe(0);
    const shifted = computeWheelRange({
      range: { from: -40, to: 10 }, spacing: 10, width: 600, appliedBars: 500,
      deltaX: -300, deltaY: 0, deltaMode: 0, sensitivity: 1, minFrom: -49,
    });
    expect(shifted.from).toBe(-49);
    expect(shifted.to).toBe(1);
    const zoomed = computeWheelRange({
      range: { from: -40, to: 10 }, spacing: 10, width: 600, appliedBars: 500,
      deltaX: 0, deltaY: 400, deltaMode: 0, sensitivity: 1, anchor: -15, anchorRatio: 0.5, minFrom: -49,
    });
    expect(zoomed.from).toBe(-49);
    expect(zoomed.to - zoomed.from).toBeGreaterThan(50);
    // Unanchored zoom-out from inside the runway keeps the right edge instead of snapping to the first bar.
    const unanchored = computeWheelRange({
      range: { from: -30, to: 10 }, spacing: 20, width: 600, appliedBars: 500,
      deltaX: 0, deltaY: 400, deltaMode: 0, sensitivity: 1, minFrom: -49,
    });
    expect(unanchored.from).toBeLessThan(0);
    expect(unanchored.to).toBeCloseTo(10);
  });

  it("wheel zoom-out never overshoots the newest bar into the future, so zooming back in stays at the mouse", () => {
    // Following the newest bar (latest at logical 999 of 1000 applied), zooming out anchored mid-plot: the right
    // edge stops at the newest bar plus the right margin instead of sailing thousands of bars into the future,
    // where the bars compress into a sliver and the next zoom-in snaps back to the newest bar.
    const appliedBars = 1000, width = 1200, latest = appliedBars - 1;
    let range = { from: 800, to: 1000 };
    let spacing = width / (range.to - range.from + 1);
    const anchorAt = (r: { from: number; to: number }, ratio: number) => (r.from - 0.5) + ratio * (r.to - r.from + 1);
    for (let step = 0; step < 40; step++) {
      const next = computeWheelRange({
        range, spacing, width, appliedBars, deltaX: 0, deltaY: 120, deltaMode: 0, sensitivity: 1,
        anchor: anchorAt(range, 0.5), anchorRatio: 0.5,
      });
      range = { from: next.from, to: next.to }; spacing = next.spacing;
      expect(range.to).toBeLessThanOrEqual(latest + 10 + 1e-9);
    }
    // Fully zoomed out the whole history fits with the newest bar at the right margin, not off-screen left.
    expect(range.from).toBeLessThanOrEqual(0 + 1e-9);
    expect(range.to - range.from).toBeGreaterThan(900);

    // Zooming back in over the older bars (quarter plot) keeps that bar under the mouse: the recomputed anchor
    // does not drift to the newest bar.
    const anchor = anchorAt(range, 0.25);
    for (let step = 0; step < 10; step++) {
      const current = anchorAt(range, 0.25);
      const next = computeWheelRange({
        range, spacing, width, appliedBars, deltaX: 0, deltaY: -120, deltaMode: 0, sensitivity: 1,
        anchor: current, anchorRatio: 0.25,
      });
      range = { from: next.from, to: next.to }; spacing = next.spacing;
      expect(anchorAt(range, 0.25)).toBeCloseTo(anchor, 6);
    }
    expect(range.to).toBeLessThan(latest);
  });

  it("sideways wheel scroll stops at the same right wall", () => {
    const scrolled = computeWheelRange({
      range: { from: 900, to: 1000 }, spacing: 6, width: 1200, appliedBars: 1000,
      deltaX: 1200, deltaY: 0, deltaMode: 0, sensitivity: 1,
    });
    expect(scrolled.to).toBeLessThanOrEqual(999 + 10);
    expect(scrolled.from).toBeCloseTo(900 + (1009 - 1000));
  });

  it("leaves fixLeftEdge off for interactive charts (the runway) and on for snapshots", () => {
    const element = { clientWidth: 800, clientHeight: 600 } as unknown as HTMLElement;
    const colors = { background: "#000", text: "#fff", fontSize: 12, separator: "#111", vertGrid: "#222", horzGrid: "#222", crosshair: "#333", crosshairLabel: "#444" };
    const base = { element, colors } as unknown as ChartViewOptions;
    expect(buildChartOptions(element, base).timeScale?.fixLeftEdge).toBe(false);
    const snap = { element, colors, snapshot: true } as unknown as ChartViewOptions;
    expect(buildChartOptions(element, snap).timeScale?.fixLeftEdge).toBe(true);
  });

  it("reads and watches wheelZoomSensitivity via typed Platform.createClient without global singleton leakage", async () => {
    let onStreamItem: ((item: unknown) => void) | null = null;
    const close = vi.fn(async () => undefined);
    let settingValue = 0.7;
    const call = vi.fn(async (action: string) => {
      if (action === "platform.settings.read") {
        return { values: { wheelZoomSensitivity: { value: settingValue } } };
      }
      throw new Error(`unexpected action ${action}`);
    });
    const ctx = {
      workspace: { identity: { get: () => ({ workspaceId: "ws-1" }) } },
      actions: { call },
      streams: {
        subscribe: vi.fn(async (_name: string, _params: unknown, cb: (item: unknown) => void) => {
          onStreamItem = cb;
          return { close };
        }),
      },
    } as unknown as ModuleContext;

    expect(await readWheelZoom(ctx, "ws-1")).toBe(0.7);
    const applied: number[] = [];
    const stop = watchWheelZoom(ctx, v => applied.push(v));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(applied).toEqual([0.7]);

    settingValue = 1.8;
    onStreamItem?.({ module: "chart", workspaceId: "ws-1", keys: ["wheelZoomSensitivity"] });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(applied).toEqual([0.7, 1.8]);

    stop();
    expect(close).toHaveBeenCalled();
  });
});
