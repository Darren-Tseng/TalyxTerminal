import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
// The drag helpers live in the design system next to TxDialog; the public entry re-exports TxDialog but not these
// internals, and this is the same source the alias resolves, so the tests exercise what the dialogs use.
import { clampDialogDrag, DIALOG_DRAG_MARGIN, dialogDragTransform, TxDialog } from "../../../../sdk/ui/src/ui/components";

/** A 600x400 dialog centred in a 1200x800 window: its offset may travel 292px right/left and 192px down/up. */
const size = { width: 600, height: 400 };
const viewport = { width: 1200, height: 800 };

describe("clampDialogDrag", () => {
  it("leaves an offset that keeps the dialog inside the window alone", () => {
    expect(clampDialogDrag({ x: 120, y: -80 }, size, viewport)).toEqual({ x: 120, y: -80 });
  });

  it("keeps the dialog's edge exactly the margin inside each side", () => {
    expect(clampDialogDrag({ x: 10_000, y: -10_000 }, size, viewport)).toEqual({ x: 292, y: -192 });
    expect(clampDialogDrag({ x: -10_000, y: 10_000 }, size, viewport)).toEqual({ x: -292, y: 192 });
  });

  it("starts from the centred position the stylesheet gives the dialog", () => {
    // 600 wide in 1200: 300px of free room each side; with the default 8px margin 292px is the most it can move.
    expect(DIALOG_DRAG_MARGIN).toBe(8);
    expect(clampDialogDrag({ x: 292, y: 192 }, size, viewport)).toEqual({ x: 292, y: 192 });
    expect(clampDialogDrag({ x: 293, y: 193 }, size, viewport)).toEqual({ x: 292, y: 192 });
  });

  it("takes a margin, so a caller can ask for more room", () => {
    expect(clampDialogDrag({ x: 10_000, y: 10_000 }, size, viewport, 32)).toEqual({ x: 268, y: 168 });
  });

  it("keeps a dialog that is bigger than the window centred on that axis instead of pushing it out", () => {
    expect(clampDialogDrag({ x: 40, y: 40 }, { width: 1400, height: 900 }, viewport)).toEqual({ x: 0, y: 0 });
    // Only the too-wide axis is held centred; the other one still moves.
    expect(clampDialogDrag({ x: 40, y: 40 }, { width: 1400, height: 400 }, viewport)).toEqual({ x: 0, y: 40 });
  });

  it("allows no movement on an axis that the margin leaves no room on", () => {
    expect(clampDialogDrag({ x: 100, y: 100 }, { width: 1184, height: 784 }, viewport)).toEqual({ x: 0, y: 0 });
  });
});

describe("dialogDragTransform", () => {
  it("adds the offset to the dialog's centred transform", () => {
    expect(dialogDragTransform({ x: 0, y: 0 })).toBe("translate(calc(-50% + 0px), calc(-50% + 0px))");
    expect(dialogDragTransform({ x: 12, y: -8 })).toBe("translate(calc(-50% + 12px), calc(-50% - 8px))");
  });
});

/** A Radix dialog is a portal, so a server render only reaches the design specimen path (preview); that is the same
    surface and the same drag attributes, which is what these cases check. */
function renderDialog(props: Record<string, unknown>) {
  return renderToStaticMarkup(createElement(TxDialog, {
    open: true, preview: true, title: "Chart settings", onOpenChange: () => {}, ...props,
  } as Parameters<typeof TxDialog>[0]));
}

describe("TxDialog draggable", () => {
  // The specimen renders the real dialog surface, whose modal container uses a layout effect; React only warns that
  // such an effect does nothing on the server. Anything else React reports still reaches the test output.
  const layoutWarning = "useLayoutEffect does nothing on the server";
  beforeAll(() => {
    vi.spyOn(console, "error").mockImplementation((message?: unknown, ...rest: unknown[]) => {
      if (typeof message === "string" && message.includes(layoutWarning)) return;
      process.stderr.write([message, ...rest].map(String).join(" ") + "\n");
    });
  });
  afterAll(() => { vi.restoreAllMocks(); });

  it("marks a draggable dialog and puts the drag handle on its title row only", () => {
    const html = renderDialog({ draggable: true });
    expect(html).toContain('data-draggable=""');
    expect(html).toContain('data-drag-handle=""');
    // The drag lives in an inline transform, over the centred one the stylesheet gives the dialog.
    expect(html).toContain("transform:translate(calc(-50% + 0px), calc(-50% + 0px))");
    // Not dragging yet, so the grabbing state is not set.
    expect(html).not.toContain("data-dragging");
    expect(html).toMatch(/<div class="tx-dialog-head" data-drag-handle=""[^>]*>Chart settings<\/div>/);
  });

  it("leaves a dialog that did not opt in exactly as it was", () => {
    const html = renderDialog({});
    expect(html).not.toContain("data-draggable");
    expect(html).not.toContain("data-drag-handle");
    expect(html).not.toContain("transform:");
    expect(html).toContain('<div class="tx-dialog-head">Chart settings</div>');
  });

  it("merges the drag transform into a caller's style prop instead of replacing it", () => {
    const html = renderDialog({ draggable: true, style: { maxWidth: 480 } });
    expect(html).toContain("max-width:480px");
    expect(html).toContain("transform:translate(calc(-50% + 0px), calc(-50% + 0px))");
  });
});

describe("settings dialogs opt in", () => {
  const dialogs = ["./ChartSettings.tsx", "./DrawingSettings.tsx", "./IndicatorSettings.tsx", "../../../../web/src/shell/PlatformControls.tsx"];
  it.each(dialogs)("%s passes draggable to TxDialog", path => {
    const source = readFileSync(new URL(path, import.meta.url), "utf8");
    expect(source).toMatch(/<TxDialog[\s\S]{0,400}?\bdraggable\b/);
  });
});
