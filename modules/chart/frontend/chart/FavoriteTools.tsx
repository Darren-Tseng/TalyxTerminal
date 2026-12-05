import { t } from "../i18n";
/* The floating favorite-tools toolbar: the drawing tools starred in the drawing toolbar, in the user's own order. Its
   handle moves it: the place and whether it is shown are kept in the panel's layout (DEC-8, beside lockedCharts), so a
   reopened panel and a restarted program keep them; the live value is the panel UI, which setUi keeps in step with the
   layout. Pressing a tool and dragging it sideways reorders the favorites in the layout, which the workspace saves; a
   press without movement arms the tool. */
import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { TxButton, TxIconButton, TxTooltip } from "@talyx/sdk";
import { OVERLAY_TOOL_REGISTRY, overlayTool, type OverlayType } from "../drawings/registry";
import { DEFAULT_FAVORITES, DEFAULT_FAVORITE_TOOLS, setLayout, setUi, useStore } from "../store";
import { DrawingToolGlyph } from "./icons";

/** A press that travels this far (either way) is a drag, not a click: below it the tool is armed. */
export const DRAG_THRESHOLD = 6;

/** Whether a saved favorite is still a drawing tool this build knows (a tool removed from the registry leaves its id). */
export function isOverlayTool(id: string): id is OverlayType {
  return OVERLAY_TOOL_REGISTRY.some(tool => tool.id === id);
}

/** The favorite list with `tool` moved to `target` places among the other tools; everything else keeps its order. */
export function reorderFavorites(order: string[], tool: string, target: number): string[] {
  if (!order.includes(tool)) return order;
  const rest = order.filter(item => item !== tool);
  const place = Math.max(0, Math.min(rest.length, target));
  return [...rest.slice(0, place), tool, ...rest.slice(place)];
}

/** Where a tool dropped at `pointerX` goes: how many OTHER tools' centres the pointer has passed. */
export function favoriteDropIndex(items: { id: string; center: number }[], tool: string, pointerX: number): number {
  return items.reduce((count, item) => count + (item.id !== tool && pointerX > item.center ? 1 : 0), 0);
}

/** The tools the floating bar shows: the favorites this build still knows, or none while it is hidden. */
export function favoriteToolsOf(favorites: string[] | undefined, ui: { hidden: boolean }): OverlayType[] {
  return ui.hidden ? [] : (favorites ?? DEFAULT_FAVORITES.drawingTools).filter(isOverlayTool);
}

/** A floating bar kept inside the room it has: its top-left leaves the chart area only when the bar is bigger than it. */
export function clampFavoriteTools(position: { x: number; y: number }, size: { width: number; height: number },
  room: { width: number; height: number }): { x: number; y: number } {
  return {
    x: Math.max(0, Math.min(position.x, room.width - size.width)),
    y: Math.max(0, Math.min(position.y, room.height - size.height)),
  };
}

export function FavoriteTools({ panelId }: { panelId: string }) {
  const favorites = useStore(state => state.layouts[panelId]?.favorites.drawingTools);
  const armed = useStore(state => state.ui[panelId]?.tool ?? null);
  const ui = useStore(state => state.ui[panelId]?.favoriteTools) ?? DEFAULT_FAVORITE_TOOLS;
  const root = useRef<HTMLDivElement>(null);
  const slots = useRef<HTMLDivElement>(null);
  // A press that dragged does not also arm the tool when the browser sends its click afterwards.
  const suppressClick = useRef(false);
  const [dragging, setDragging] = useState<string | null>(null);
  const [moving, setMoving] = useState<{ x: number; y: number } | null>(null);
  const tools = favoriteToolsOf(favorites, ui);
  if (!tools.length) return null;
  const position = moving ?? ui;

  /** The tool buttons' centres right now: the geometry a reorder is measured against. */
  const centres = (): { id: string; center: number }[] => {
    const bar = slots.current;
    if (!bar) return [];
    return [...bar.querySelectorAll<HTMLElement>("[data-tool]")].map(element => {
      const rect = element.getBoundingClientRect();
      return { id: element.dataset.tool!, center: rect.left + rect.width / 2 };
    });
  };

  const startMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const bar = root.current;
    // Buttons belong to the tool, not the bar: only the handle and the bar's own background move it.
    if (event.button !== 0 || !bar || (event.target as HTMLElement).closest("button")) return;
    const room = bar.offsetParent as HTMLElement | null;
    if (!room) return;
    const rect = bar.getBoundingClientRect();
    const size = { width: rect.width, height: rect.height };
    const space = { width: room.clientWidth, height: room.clientHeight };
    const origin = { x: event.clientX, y: event.clientY };
    const start = { x: ui.x, y: ui.y };
    let last = start;
    const move = (moveEvent: PointerEvent) => {
      last = clampFavoriteTools({ x: start.x + moveEvent.clientX - origin.x, y: start.y + moveEvent.clientY - origin.y }, size, space);
      setMoving(last);
    };
    const finish = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      setMoving(null);
      // setUi keeps the panel's layout (what the workspace saves) in step with this place.
      if (last.x !== start.x || last.y !== start.y) setUi(panelId, { favoriteTools: { hidden: ui.hidden, x: last.x, y: last.y } });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  };

  const startReorder = (event: ReactPointerEvent<HTMLButtonElement>, tool: OverlayType) => {
    if (event.button !== 0) return;
    // A new press starts a new gesture: an old drag's click, if the pointer left the button, is not this one.
    suppressClick.current = false;
    const measured = centres();
    if (!measured.length) return;
    const order = [...(favorites ?? DEFAULT_FAVORITES.drawingTools)];
    const startX = event.clientX, startY = event.clientY;
    let dragged = false, lastOrder = order;
    const move = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX, dy = moveEvent.clientY - startY;
      if (!dragged && Math.abs(dx) < DRAG_THRESHOLD && Math.abs(dy) < DRAG_THRESHOLD) return;
      if (!dragged) { dragged = true; setDragging(tool); }
      // Left and right: a small vertical wobble while dragging sideways keeps reordering.
      if (Math.abs(dx) < DRAG_THRESHOLD) return;
      const next = reorderFavorites(order, tool, favoriteDropIndex(measured, tool, moveEvent.clientX));
      if (next.join("\n") === lastOrder.join("\n")) return;
      lastOrder = next;
      setLayout(panelId, layout => ({ ...layout, favorites: { ...layout.favorites, drawingTools: next } }));
    };
    const finish = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      setDragging(null);
      if (dragged) suppressClick.current = true;
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  };

  return <div ref={root} className="chart-favtools tx-glass" role="toolbar" aria-label={t("Favorite tools")}
    data-dragging={dragging || moving ? "" : undefined}
    style={{ left: position.x, top: position.y }} onPointerDown={startMove}>
    <span className="chart-ft-handle" title={t("Drag to move")} aria-hidden="true">{"⋮⋮"}</span>
    <div ref={slots} className="chart-ft-tools">
      {tools.map(tool => <span key={tool} data-tool={tool} className="chart-ft-slot" data-dragging={dragging === tool ? "" : undefined}>
        <TxTooltip label={overlayTool(tool).label}>
          <TxButton variant="tool" size="sm" aria-pressed={armed === tool} aria-label={overlayTool(tool).label}
            title={t("Drag to reorder")}
            onPointerDown={event => startReorder(event, tool)}
            onClick={() => { if (suppressClick.current) { suppressClick.current = false; return; } setUi(panelId, { tool }); }}>
            <DrawingToolGlyph type={tool} />
          </TxButton>
        </TxTooltip>
      </span>)}
    </div>
    <TxIconButton className="chart-ft-close" size="sm" icon="close" label={t("Hide favorite tools")}
      onClick={() => setUi(panelId, { favoriteTools: { ...ui, hidden: true } })} />
  </div>;
}
