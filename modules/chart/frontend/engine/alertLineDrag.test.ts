/* An alert line's resize cursor belongs to the alert line while the pointer is over it or dragging it. The chart's
   crosshair handler must know that, because it otherwise writes its own cursor onto the same element on every move and
   wipes the resize cursor. The element and the pane are stubbed here: the line sits at y 50, prices run 100 at y 50. */
import { describe, expect, it } from "vitest";

import { ALERT_GRAB, AlertLineDrag, alertLineOwnsCursor, type AlertLineDragHost } from "./alertLineDrag";
import type { AlertLine } from "./alertLines";

const LINE: AlertLine = { key: "a1:100", alertId: "a1", price: 100, draggable: true };

type Listener = (event: Record<string, unknown>) => void;

function elementStub() {
  const handlers = new Map<string, Listener>();
  const element = {
    style: {} as CSSStyleDeclaration,
    addEventListener: (type: string, handler: Listener) => { handlers.set(type, handler); },
    removeEventListener: (type: string) => { handlers.delete(type); },
    focus: () => {},
    setPointerCapture: () => {},
    hasPointerCapture: () => false,
    releasePointerCapture: () => {},
  } as unknown as HTMLElement;
  const fire = (type: string, event: Record<string, unknown> = {}) => handlers.get(type)?.({
    button: 0, pointerId: 1, clientX: 10, clientY: 50, stopPropagation: () => {}, stopImmediatePropagation: () => {},
    preventDefault: () => {}, ...event,
  });
  return { element, fire };
}

function harness() {
  const { element, fire } = elementStub();
  const previews: { key: string; price: number }[] = [];
  const moved: { alertId: string; price: number }[] = [];
  const panning: boolean[] = [];
  const host: AlertLineDragHost = {
    element,
    paneAt: (_clientX, clientY) => ({ pane: 0, y: clientY }),
    localY: (_clientX, clientY) => clientY,
    pricePane: () => 0,
    yToPrice: y => 100 + (50 - y),
    priceToY: price => 50 - (price - 100),
    lineAt: y => (Math.abs(y - 50) <= ALERT_GRAB ? LINE : null),
    hasLine: key => key === LINE.key,
    preview: (key, price) => { previews.push({ key, price }); },
    precision: () => 2,
    setPanning: on => { panning.push(on); },
    onMoved: (alertId, price) => { moved.push({ alertId, price }); },
  } as AlertLineDragHost;
  return { element, fire, host, previews, moved, panning };
}

describe("an alert line owns the pointer's cursor", () => {
  it("puts the resize cursor on while the pointer is over a draggable line and takes it away on leaving", () => {
    const { element, fire, host } = harness();
    const drag = new AlertLineDrag(host);
    expect(alertLineOwnsCursor(element)).toBe(false);
    fire("pointermove", { clientY: 50 });
    expect(element.style.cursor).toBe("ns-resize");
    expect(alertLineOwnsCursor(element)).toBe(true);
    fire("pointermove", { clientY: 20 });
    expect(element.style.cursor).toBe("");
    expect(alertLineOwnsCursor(element)).toBe(false);
    drag.dispose();
  });

  it("keeps the cursor while dragging the line and gives it back on release", () => {
    const { element, fire, host, moved, panning } = harness();
    const drag = new AlertLineDrag(host);
    fire("pointermove", { clientY: 50 });
    fire("pointerdown", { clientY: 50 });
    expect(element.style.cursor).toBe("ns-resize");
    expect(alertLineOwnsCursor(element)).toBe(true);
    expect(panning).toEqual([false]);
    fire("pointermove", { clientY: 45 });
    expect(alertLineOwnsCursor(element)).toBe(true);
    fire("pointerup", { clientY: 45 });
    expect(moved).toEqual([{ alertId: "a1", price: 105 }]);
    expect(element.style.cursor).toBe("");
    expect(alertLineOwnsCursor(element)).toBe(false);
    expect(panning).toEqual([false, true]);
    drag.dispose();
  });

  it("puts the line back and drops the cursor when Esc cancels the drag", () => {
    const { element, fire, host, previews, moved } = harness();
    const drag = new AlertLineDrag(host);
    fire("pointermove", { clientY: 50 });
    fire("pointerdown", { clientY: 50 });
    fire("pointermove", { clientY: 45 });
    fire("keydown", { key: "Escape" });
    expect(previews.at(-1)).toEqual({ key: LINE.key, price: 100 });
    expect(moved).toEqual([]);
    expect(element.style.cursor).toBe("");
    expect(alertLineOwnsCursor(element)).toBe(false);
    drag.dispose();
  });

  it("hands the cursor over to an armed drawing tool without wiping its crosshair", () => {
    const { element, fire, host } = harness();
    const drag = new AlertLineDrag(host);
    fire("pointermove", { clientY: 50 });
    expect(alertLineOwnsCursor(element)).toBe(true);
    // The controller arms the tool first, then the binding stops alert editing.
    element.style.cursor = "crosshair";
    drag.setEditing(false);
    expect(alertLineOwnsCursor(element)).toBe(false);
    expect(element.style.cursor).toBe("crosshair");
    drag.dispose();
  });

  it("stops owning the cursor when the chart goes away mid-hover", () => {
    const { element, fire, host } = harness();
    const drag = new AlertLineDrag(host);
    fire("pointermove", { clientY: 50 });
    expect(alertLineOwnsCursor(element)).toBe(true);
    drag.dispose();
    expect(alertLineOwnsCursor(element)).toBe(false);
    expect(element.style.cursor).toBe("");
  });
});
