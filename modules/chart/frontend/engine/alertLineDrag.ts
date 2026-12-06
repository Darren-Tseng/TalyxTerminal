/* Dragging one of an alert's price lines on the chart (TradingView's alert line). A line can be dragged when its alert has
   exactly one value to change; the press takes the pointer (captured) so the engine neither pans nor scrolls, the line
   follows the pointer, and the release hands the new price to the chart's owner. Esc, a lost pointer or a cancelled press
   puts the line back. A drawing tool being armed owns the pointer instead: alert editing is off then. */
import type { AlertLine } from "./alertLines";

/** How near an alert line's own y the pointer grabs it. */
export const ALERT_GRAB = 4;

/** Charts whose alert line owns the pointer's cursor right now: the pointer is over a draggable line or dragging one.
    The chart element's cursor then belongs to AlertLineDrag, and the chart's crosshair handler must not overwrite it. */
const CURSOR_OWNERS = new WeakSet<HTMLElement>();

/** Whether an alert line owns the chart element's cursor: the pointer is hovering a draggable line or dragging one. The
    chart's crosshair handler asks before it sets a cursor from the crosshair, which would otherwise wipe the resize
    cursor on every crosshair move. */
export function alertLineOwnsCursor(element: HTMLElement): boolean { return CURSOR_OWNERS.has(element); }

export interface AlertLineDragHost {
  element: HTMLElement;
  /** The price pane's index and a client point in its plot coordinates, or null outside a pane. */
  paneAt(clientX: number, clientY: number): { pane: number; y: number } | null;
  localY(clientX: number, clientY: number): number;
  pricePane(): number;
  /** A price at the pane's y and back; null when the scale cannot place it. */
  yToPrice(y: number): number | null;
  priceToY(price: number): number | null;
  /** The draggable line within a few pixels of a y in the price pane. */
  lineAt(y: number): AlertLine | null;
  /** The line at `key` is still drawn (an alert can leave the chart under a drag). */
  hasLine(key: string): boolean;
  /** The line and its label at a new price, before anything is sent. */
  preview(key: string, price: number): void;
  /** The price the scale shows: a dragged line lands on a value it can draw. */
  precision(): number;
  /** The chart pans from a press on the canvas; off while a line is dragged. */
  setPanning(on: boolean): void;
  /** The drag ended on a new price; the chart's owner submits it. */
  onMoved(alertId: string, price: number): void;
}

/** An alert line being dragged: the line, the price it was grabbed at, and how far the pointer was from that price (so the
    line stays where it was grabbed rather than jumping under the pointer). */
type AlertDrag = { pointerId: number; key: string; alertId: string; original: number; price: number; offset: number; cursor: string };

export class AlertLineDrag {
  private drag: AlertDrag | null = null;
  /** The pointer is near a draggable alert line and the resize cursor is ours. */
  private cursorSet = false;
  private enabled: boolean;

  constructor(private readonly host: AlertLineDragHost, enabled = true) {
    this.enabled = enabled;
    const { element } = host;
    element.addEventListener("pointerdown", this.pointerDown, { capture: true });
    element.addEventListener("pointermove", this.pointerMove, { capture: true, passive: false });
    element.addEventListener("pointerup", this.pointerUp, { capture: true });
    element.addEventListener("pointercancel", this.pointerCancel, { capture: true });
    element.addEventListener("lostpointercapture", this.pointerCancel, { capture: true });
    element.addEventListener("mousedown", this.mouseDown, true);
    element.addEventListener("keydown", this.key, true);
  }

  dispose(): void {
    const { element } = this.host;
    element.removeEventListener("pointerdown", this.pointerDown, { capture: true });
    element.removeEventListener("pointermove", this.pointerMove, { capture: true } as EventListenerOptions);
    element.removeEventListener("pointerup", this.pointerUp, { capture: true });
    element.removeEventListener("pointercancel", this.pointerCancel, { capture: true });
    element.removeEventListener("lostpointercapture", this.pointerCancel, { capture: true });
    element.removeEventListener("mousedown", this.mouseDown, true);
    element.removeEventListener("keydown", this.key, true);
    if (this.drag) this.end("gone");
    // A hover cursor left on a chart that is going away must not keep claiming the element.
    this.giveCursor(this.cursorSet);
  }

  /** Whether alert lines can be dragged: off while a drawing tool is armed and owns the pointer. */
  setEditing(enabled: boolean): void {
    if (enabled === this.enabled) return;
    // A tool being armed takes the pointer: the drag is put back and the hover cursor handed over without touching the
    // tool's own cursor (the controller sets it before this call).
    if (!enabled) { this.end("cancel", false); this.giveCursor(false); }
    this.enabled = enabled;
  }

  /** The alert lines changed under a drag: a line whose alert left the chart ends the drag. */
  linesChanged(): void {
    if (this.drag && !this.host.hasLine(this.drag.key)) this.end("gone");
  }

  /** Puts the alert line's resize cursor on the chart element and records that the line owns it. */
  private takeCursor(): void {
    CURSOR_OWNERS.add(this.host.element);
    this.cursorSet = true;
    this.host.element.style.cursor = "ns-resize";
  }

  /** Gives the cursor back: `restore` puts `cursor` back on the element (false leaves the one another owner set, e.g. an
      armed drawing tool's crosshair), and the alert line stops owing it either way. */
  private giveCursor(restore: boolean, cursor = ""): void {
    CURSOR_OWNERS.delete(this.host.element);
    this.cursorSet = false;
    if (restore) this.host.element.style.cursor = cursor;
  }

  /** A price at the chart's precision: a dragged line lands on a value the scale can show. */
  private roundedPrice(price: number): number {
    return Number(price.toFixed(Math.max(0, Math.min(12, this.host.precision()))));
  }

  private preview(drag: AlertDrag, price: number): void {
    if (price === drag.price) return;
    drag.price = price;
    this.host.preview(drag.key, price);
  }

  /** Ends a drag: `move` sends the new price to the chart's owner, `cancel` puts the line back, `gone` drops a line whose
      alert left the chart. `restoreCursor` is off when a drawing tool already set its own cursor. */
  private end(outcome: "move" | "cancel" | "gone", restoreCursor = true): void {
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;
    try { if (this.host.element.hasPointerCapture(drag.pointerId)) this.host.element.releasePointerCapture(drag.pointerId); } catch { /* already released */ }
    this.host.setPanning(true);
    // Every outcome puts the pointer's own cursor back, the line disappearing under the drag included; the alert line
    // stops owning the cursor either way.
    this.giveCursor(restoreCursor, this.enabled ? drag.cursor : "");
    if (outcome === "gone") return;
    if (outcome === "move") { if (drag.price !== drag.original) this.host.onMoved(drag.alertId, drag.price); return; }
    this.host.preview(drag.key, drag.original);
  }

  /** A press on an alert line starts its drag, before the engine's own press (which is stopped) and the drawing tool's. */
  private readonly pointerDown = (event: PointerEvent) => {
    if (!this.enabled || this.drag || event.button !== 0) return;
    const hit = this.host.paneAt(event.clientX, event.clientY);
    if (!hit || hit.pane !== this.host.pricePane()) return;
    const line = this.host.lineAt(hit.y);
    if (!line) return;
    const price = this.host.yToPrice(hit.y);
    if (price === null || !Number.isFinite(price)) return;
    event.stopPropagation(); event.preventDefault();
    this.host.element.focus({ preventScroll: true });
    // The cursor we put back is the one before the hover's resize cursor, not that cursor itself.
    const cursor = this.cursorSet ? "" : this.host.element.style.cursor;
    this.drag = { pointerId: event.pointerId, key: line.key, alertId: line.alertId, original: line.price, price: line.price, offset: price - line.price, cursor };
    try { this.host.element.setPointerCapture(event.pointerId); } catch { /* the pointer still moves over the element */ }
    this.host.setPanning(false);
    this.takeCursor();
  };

  /** The compatibility press after an alert's pointer press: the engine starts panning from mousedown, so it stops here. */
  private readonly mouseDown = (event: MouseEvent) => {
    if (!this.drag) return;
    event.stopImmediatePropagation(); event.preventDefault();
  };

  private readonly pointerMove = (event: PointerEvent) => {
    const drag = this.drag;
    if (drag) {
      if (event.pointerId !== drag.pointerId) return;
      event.stopPropagation(); event.preventDefault();
      const price = this.host.yToPrice(this.host.localY(event.clientX, event.clientY));
      if (price === null || !Number.isFinite(price)) return;
      this.preview(drag, this.roundedPrice(price - drag.offset));
      return;
    }
    if (!this.enabled) return;
    const hit = this.host.paneAt(event.clientX, event.clientY);
    const near = !!hit && hit.pane === this.host.pricePane() && this.host.lineAt(hit.y) !== null;
    if (near === this.cursorSet) return;
    if (near) this.takeCursor(); else this.giveCursor(true);
  };

  private readonly pointerUp = (event: PointerEvent) => {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    event.stopPropagation(); event.preventDefault();
    // The pane can be left while dragging (an extrapolated price may be zero or negative): nothing is sent then.
    if (!(drag.price > 0)) { this.end("cancel"); return; }
    this.end("move");
  };

  /** A cancelled pointer (the window lost it) leaves the alert where it was, like Esc. */
  private readonly pointerCancel = (event: PointerEvent) => {
    if (!this.drag || event.pointerId !== this.drag.pointerId) return;
    this.end("cancel");
  };

  /** Esc while dragging puts the line back where it was (the drawing tool's Esc then still works). */
  private readonly key = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !this.drag) return;
    event.stopImmediatePropagation(); event.preventDefault();
    this.end("cancel");
  };
}
