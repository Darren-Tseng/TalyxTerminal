import { describe, expect, it } from "vitest";

import {
  anchorHandlesAtY,
  hitTestOverlayInteractionSurface,
  overlayControlHandles,
  overlayEdgeCursor,
  overlayHandleCursor,
  positionPixels,
} from "./interactionGeometry";

describe("one-click position", () => {
  it("puts a long's target above and stop below the entry, a tenth of the pane away, 20 bars to the right", () => {
    expect(positionPixels("long_position", { x: 100, y: 300 }, 500, 6, 600)).toEqual([{ x: 220, y: 250 }, { x: 220, y: 350 }]);
  });

  it("puts a short's target below and stop above", () => {
    expect(positionPixels("short_position", { x: 100, y: 300 }, 500, 6, 600)).toEqual([{ x: 220, y: 350 }, { x: 220, y: 250 }]);
  });

  it("follows the chart in view: a taller pane and wider bars move them further", () => {
    expect(positionPixels("long_position", { x: 0, y: 400 }, 800, 12, 900)).toEqual([{ x: 240, y: 320 }, { x: 240, y: 480 }]);
  });

  it("keeps a 120px-wide floor on a zoomed-out chart instead of a few pixels", () => {
    // 20 bars at 3px each is only 60px: the box must stay wide enough to see and drag.
    expect(positionPixels("long_position", { x: 100, y: 300 }, 500, 3, 600)[0].x).toBe(220);
    expect(positionPixels("short_position", { x: 100, y: 300 }, 500, 1, 600)[0].x).toBe(220);
  });

  it("caps the default width at a third of the pane on a narrow chart", () => {
    // 20 bars at 30px each is 600px; a 300px pane gets a third of it (100px) so the box stays inside the chart.
    expect(positionPixels("long_position", { x: 100, y: 300 }, 500, 30, 300)[0].x).toBe(200);
  });

  it("keeps the floor on a pane that reports no width yet", () => {
    // A hidden or still-laying-out pane reports 0: never collapse the box to nothing.
    expect(positionPixels("long_position", { x: 100, y: 300 }, 500, 1, 0)[0].x).toBe(220);
  });
});

describe("a position's control handles are its four edges", () => {
  // Entry at (100, 300), target at (220, 250), stop at (220, 350): the target and stop share the right side's time.
  const long = overlayControlHandles("long_position", [{ x: 100, y: 300 }, { x: 220, y: 250 }, { x: 220, y: 350 }]);

  it("replaces the three point anchors with the four edge midpoints", () => {
    expect(long).toHaveLength(4);
    expect(long.every((handle) => handle.kind === "derived" && handle.edge !== undefined)).toBe(true);
    expect(long.map((handle) => handle.id)).toEqual([
      "derived:edge:top", "derived:edge:bottom", "derived:edge:left", "derived:edge:right",
    ]);
    // Top is the target's price row, bottom the stop's, and the two time edges sit on the entry's and target's columns.
    expect(long.map((handle) => handle.point)).toEqual([
      { x: 160, y: 250 }, { x: 160, y: 350 }, { x: 100, y: 300 }, { x: 220, y: 300 },
    ]);
  });

  it("keeps the target and stop sides on a short where they are above and below the entry", () => {
    const short = overlayControlHandles("short_position", [{ x: 100, y: 300 }, { x: 220, y: 350 }, { x: 220, y: 250 }]);
    expect(short.map((handle) => handle.edge)).toEqual(["top", "bottom", "left", "right"]);
    // A short's target is below the entry: the "top" (target) edge is the lower row, the "bottom" (stop) edge the upper.
    expect(short.map((handle) => handle.point)).toEqual([
      { x: 160, y: 350 }, { x: 160, y: 250 }, { x: 100, y: 300 }, { x: 220, y: 300 },
    ]);
  });

  it("carries each edge's whole segment, not just its midpoint", () => {
    expect(long.map((handle) => handle.segment)).toEqual([
      [{ x: 100, y: 250 }, { x: 220, y: 250 }],
      [{ x: 100, y: 350 }, { x: 220, y: 350 }],
      [{ x: 100, y: 250 }, { x: 100, y: 350 }],
      [{ x: 220, y: 250 }, { x: 220, y: 350 }],
    ]);
  });

  it("takes a hit on each edge midpoint, and the edge at the pointer wins over the box behind it", () => {
    const surface = { type: "long_position" as const, figures: [], handles: long, tolerance: 8 };
    expect(hitTestOverlayInteractionSurface(surface, { x: 160, y: 250 })).toMatchObject({
      kind: "handle", handle: { id: "derived:edge:top", edge: "top" },
    });
    expect(hitTestOverlayInteractionSurface(surface, { x: 100, y: 302 })).toMatchObject({
      kind: "handle", handle: { id: "derived:edge:left", edge: "left" },
    });
    expect(hitTestOverlayInteractionSurface(surface, { x: 220, y: 298 })).toMatchObject({
      kind: "handle", handle: { id: "derived:edge:right", edge: "right" },
    });
    expect(hitTestOverlayInteractionSurface(surface, { x: 160, y: 351 })).toMatchObject({
      kind: "handle", handle: { id: "derived:edge:bottom", edge: "bottom" },
    });
    // Far from any edge: no handle (the surface has no figures here).
    expect(hitTestOverlayInteractionSurface(surface, { x: 160, y: 300 })).toBeNull();
  });

  it("grabs an edge anywhere along it, while the box's inside still hits the box", () => {
    const box = { type: "rect" as const, attrs: { x: 100, y: 250, width: 120, height: 100 } };
    const surface = { type: "long_position" as const, figures: [box], handles: long, tolerance: 8 };
    // Away from every midpoint, on each of the four edges.
    expect(hitTestOverlayInteractionSurface(surface, { x: 120, y: 250 })).toMatchObject({
      kind: "handle", handle: { id: "derived:edge:top", edge: "top" },
    });
    expect(hitTestOverlayInteractionSurface(surface, { x: 200, y: 351 })).toMatchObject({
      kind: "handle", handle: { id: "derived:edge:bottom", edge: "bottom" },
    });
    expect(hitTestOverlayInteractionSurface(surface, { x: 101, y: 340 })).toMatchObject({
      kind: "handle", handle: { id: "derived:edge:left", edge: "left" },
    });
    expect(hitTestOverlayInteractionSurface(surface, { x: 219, y: 260 })).toMatchObject({
      kind: "handle", handle: { id: "derived:edge:right", edge: "right" },
    });
    // Inside the box, away from every edge, the press moves the whole box.
    expect(hitTestOverlayInteractionSurface(surface, { x: 160, y: 300 })).toMatchObject({ kind: "geometry" });
  });

  it("misses just outside an edge's tolerance instead of stealing the press", () => {
    const box = { type: "rect" as const, attrs: { x: 100, y: 250, width: 120, height: 100 } };
    const surface = { type: "long_position" as const, figures: [box], handles: long, tolerance: 8 };
    expect(hitTestOverlayInteractionSurface(surface, { x: 160, y: 240 })).toBeNull();
    expect(hitTestOverlayInteractionSurface(surface, { x: 160, y: 360 })).toBeNull();
  });

  it("puts the right edge on the box's rightmost column when the three times disagree", () => {
    // The stop is further right than the target: the right edge must still be the box's outer edge.
    const uneven = overlayControlHandles("long_position", [{ x: 100, y: 300 }, { x: 220, y: 250 }, { x: 260, y: 350 }]);
    const right = uneven.find((handle) => handle.edge === "right")!;
    expect(right.point).toEqual({ x: 260, y: 300 });
    expect(right.segment).toEqual([{ x: 260, y: 250 }, { x: 260, y: 350 }]);
    const top = uneven.find((handle) => handle.edge === "top")!;
    expect(top.segment).toEqual([{ x: 100, y: 250 }, { x: 260, y: 250 }]);
    const surface = { type: "long_position" as const, figures: [], handles: uneven, tolerance: 8 };
    expect(hitTestOverlayInteractionSurface(surface, { x: 258, y: 320 })).toMatchObject({
      kind: "handle", handle: { id: "derived:edge:right", edge: "right" },
    });
  });
});

describe("a handle's cursor follows what it moves", () => {
  it("asks for up/down resizes on a position's price edges and sideways ones on its time edges", () => {
    const handles = overlayControlHandles("long_position", [{ x: 100, y: 300 }, { x: 220, y: 250 }, { x: 220, y: 350 }]);
    expect(handles.map((handle) => overlayHandleCursor(handle))).toEqual(["ns-resize", "ns-resize", "ew-resize", "ew-resize"]);
    expect(overlayEdgeCursor("top")).toBe("ns-resize");
    expect(overlayEdgeCursor("bottom")).toBe("ns-resize");
    expect(overlayEdgeCursor("left")).toBe("ew-resize");
    expect(overlayEdgeCursor("right")).toBe("ew-resize");
  });

  it("keeps the plain pointer on handles that are not an edge", () => {
    const [start] = overlayControlHandles("trendline", [{ x: 0, y: 0 }, { x: 100, y: 100 }]);
    expect(overlayHandleCursor(start)).toBe("pointer");
  });
});

describe("anchoring handles to a price row", () => {
  const handles = overlayControlHandles("volume_profile", [{ x: 10, y: 80 }, { x: 110, y: 30 }]);

  it("leaves the volume profile's two anchors on the range ends", () => {
    expect(handles.map((handle) => handle.id)).toEqual(["anchor:0", "anchor:1"]);
    expect(handles.map((handle) => handle.point)).toEqual([{ x: 10, y: 80 }, { x: 110, y: 30 }]);
  });

  it("moves every anchor to the same row without touching its time, and leaves derived handles alone", () => {
    expect(anchorHandlesAtY(handles, 110).map((handle) => handle.point)).toEqual([{ x: 10, y: 110 }, { x: 110, y: 110 }]);
    const derived = overlayControlHandles("long_position", [{ x: 100, y: 300 }, { x: 220, y: 250 }, { x: 220, y: 350 }]);
    expect(anchorHandlesAtY(derived, 110).map((handle) => handle.point)).toEqual(derived.map((handle) => handle.point));
  });

  it("keeps the handles where they are when there is no row to anchor to", () => {
    expect(anchorHandlesAtY(handles, null).map((handle) => handle.point)).toEqual(handles.map((handle) => handle.point));
  });
});
