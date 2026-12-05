import { describe, expect, it } from "vitest";

import { extendStroke, MAX_STROKE_POINTS, MIN_STROKE_STEP } from "./stroke";

describe("freehand stroke sampling", () => {
  it("takes the first sample and then every move the pointer makes", () => {
    let stroke = extendStroke([], { x: 10, y: 10 });
    expect(stroke).toEqual([{ x: 10, y: 10 }]);
    stroke = extendStroke(stroke, { x: 20, y: 12 });
    stroke = extendStroke(stroke, { x: 31, y: 20 });
    expect(stroke).toEqual([{ x: 10, y: 10 }, { x: 20, y: 12 }, { x: 31, y: 20 }]);
  });

  it("drops a sample closer to the last one than the visible step, keeping the stroke as it was", () => {
    const start = extendStroke([], { x: 0, y: 0 });
    const jitter = { x: MIN_STROKE_STEP - 0.1, y: 0 };
    expect(extendStroke(start, jitter)).toBe(start);
    expect(extendStroke(start, { x: 0, y: 0 })).toBe(start);
    const moved = { x: MIN_STROKE_STEP + 0.1, y: 0 };
    expect(extendStroke(start, moved)).toEqual([{ x: 0, y: 0 }, moved]);
  });

  it("caps the stroke at the document's point limit so the commit stays valid", () => {
    let stroke = extendStroke([], { x: 0, y: 0 });
    for (let step = 1; step < MAX_STROKE_POINTS + 500; step += 1) {
      stroke = extendStroke(stroke, { x: step * MIN_STROKE_STEP * 2, y: 0 });
    }
    expect(stroke).toHaveLength(MAX_STROKE_POINTS);
    // A full stroke ignores further samples instead of overflowing the document.
    expect(extendStroke(stroke, { x: 100_000, y: 100_000 })).toBe(stroke);
  });

  it("never changes the stroke it was given", () => {
    const start = [{ x: 0, y: 0 }];
    extendStroke(start, { x: 10, y: 0 });
    expect(start).toEqual([{ x: 0, y: 0 }]);
  });
});
