/* Pure selection helpers for the drawing toolbar's TradingView cursor flyout: what each menu item changes in PanelUi
   and in the chart's persisted display, and when Esc leaves eraser mode. */
import type { PanelUi } from "../store";
import type { CursorMode } from "../wire";

export interface CursorMenuUiPatch { tool: PanelUi["tool"]; eraser: boolean }
export type CursorMenuDisplayPatch = { cursorMode?: CursorMode; longPressTooltip?: boolean };

/** Picking a cursor mode stores it on the chart's display and puts the pointer back to the cursor (no tool, no eraser). */
export function cursorModeMenuItem(mode: CursorMode): { ui: CursorMenuUiPatch; display: { cursorMode: CursorMode } } {
  return { ui: { tool: null, eraser: false }, display: { cursorMode: mode } };
}

/** Highlighter arms the existing drawing tool; the persisted cursor mode is left as it was for when the tool is done. */
export function highlighterMenuItem(): { ui: CursorMenuUiPatch } {
  return { ui: { tool: "highlighter", eraser: false } };
}

/** Erase enters the eraser mode: the pointer returns to the chart and drawings under clicks/drags are removed. */
export function eraserMenuItem(): { ui: CursorMenuUiPatch } {
  return { ui: { tool: null, eraser: true } };
}

/** The main Cross button: back to the selected cursor mode, leaving any drawing tool or the eraser. */
export function crossMenuItem(): { ui: CursorMenuUiPatch } {
  return { ui: { tool: null, eraser: false } };
}

/** The long-press tooltip switch is a display preference of the chart, independent of what the pointer is doing. */
export function longPressMenuItem(enabled: boolean): { display: { longPressTooltip: boolean } } {
  return { display: { longPressTooltip: enabled } };
}

const EDITING_TARGET = "input, textarea, [contenteditable], [role=dialog], [role=menu]";

/** Esc leaves eraser mode, unless focus is in an input, menu or dialog (there Esc belongs to that control). */
export function eraserEscapeDisarms(event: { key: string; target: EventTarget | null }, ui: Pick<PanelUi, "eraser">): boolean {
  if (!ui.eraser || event.key !== "Escape") return false;
  const target = event.target as { closest?: (selector: string) => unknown } | null;
  return !(target && typeof target.closest === "function" && target.closest(EDITING_TARGET));
}
