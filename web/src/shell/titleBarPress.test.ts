/* The title bar moves the desktop window, but a dialog opened from it portals its content to the body while React keeps
   bubbling its events up the component tree: those presses must not move the window (a caption drag restores a
   maximized window, which is the reported "the outer window shrinks" bug). */
import { describe, expect, it } from "vitest";
import { pressBelongsToBar } from "./titleBarPress";

const bar = (children: unknown[]) => ({
  contains: (node: unknown) => children.includes(node),
});

describe("pressBelongsToBar", () => {
  it("accepts a press on the bar or a control inside it", () => {
    const logo = { tag: "logo" }, spacer = { tag: "spacer" };
    expect(pressBelongsToBar(bar([logo, spacer]), logo)).toBe(true);
    expect(pressBelongsToBar(bar([logo, spacer]), spacer)).toBe(true);
  });

  it("rejects a press from a dialog portalled out of the bar", () => {
    // The settings dialog lives in the body: the bar's DOM containment is false even though React bubbles the event.
    expect(pressBelongsToBar(bar([]), { tag: "settings-dialog-title" })).toBe(false);
  });

  it("rejects a press without a target", () => {
    expect(pressBelongsToBar(bar([]), null)).toBe(false);
    expect(pressBelongsToBar(bar([]), undefined)).toBe(false);
  });
});
