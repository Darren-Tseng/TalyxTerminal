/* DEC-8: the panel UI a reload must keep (its magnet, the two magnet ranges and the floating favorite-tools toolbar's
   place) is kept in the workspace-saved layout, beside lockedCharts. These are the seams that make "drag it, close the
   panel, reopen it, restart the program" keep it. */
import { beforeEach, expect, it, vi } from "vitest";
import type { Json, ModuleContext } from "@talyx/sdk";
import { initialLayout, panelStateOf } from "./module";
import {
  DEFAULT_FAVORITES, DEFAULT_FAVORITE_TOOLS, DEFAULT_STRONG_RANGE, DEFAULT_WEAK_RANGE, magnetOf, magnetRangeOf,
  newPanelUi, onlyActiveChanged, setUi, store, withLayoutDefaults, type Layout,
} from "./store";

const NO_SYNC = { symbol: false, interval: false, crosshair: true, time: false, dateRange: false };
const PANEL = "p1";

/** A layout as v0.3.0 saved it before the panel UI was kept in it. */
function oldLayout(extra: Partial<Layout> = {}): Layout {
  return { arrangement: "1", charts: ["c1"], active: "c1", sync: NO_SYNC, favorites: DEFAULT_FAVORITES, ...extra };
}

function seed(layout: Layout): void {
  store.setState({ layouts: { [PANEL]: layout }, ui: { [PANEL]: newPanelUi(layout) }, charts: {} });
}

/** The panel of another activation: what initialLayout loads a saved workspace through (adopt answers, one chart). */
function openSavedPanel(initialState: Json): ModuleContext {
  const chart = {
    chartId: "c1", revision: 4, drawingGroup: "g", canUndo: false, canRedo: false,
    document: { instrument: { instrumentId: "i1" }, series: { seriesId: "s1", timeframe: "1d" } },
  };
  return {
    initialState,
    routes: {
      fetch: vi.fn(async (path: string) => ({
        ok: true, status: 200,
        json: async () => path === "/charts/adopt" ? { charts: { c1: "c1" } } : chart,
      })),
      websocket: vi.fn(() => ({ binaryType: "", onopen: null, onmessage: null, onclose: null, onerror: null, close: vi.fn() })),
    },
  } as unknown as ModuleContext;
}

beforeEach(() => seed(oldLayout()));

it("a workspace saved before the panel UI was kept takes the defaults, field by field", () => {
  const layout = withLayoutDefaults(oldLayout());
  expect(layout).toMatchObject({
    magnet: "off",
    weakRange: DEFAULT_WEAK_RANGE,
    strongRange: DEFAULT_STRONG_RANGE,
    favoriteTools: DEFAULT_FAVORITE_TOOLS,
  });
  // The layout is what the live panel UI starts from when the panel opens again.
  expect(newPanelUi(layout)).toMatchObject({ magnet: "off", weakRange: 30, strongRange: 120, favoriteTools: { ...DEFAULT_FAVORITE_TOOLS } });
  expect(newPanelUi()).toMatchObject({ magnet: "off", weakRange: 30, strongRange: 120, favoriteTools: { ...DEFAULT_FAVORITE_TOOLS } });
});

it("keeps what a save names and falls back on what this build can't use", () => {
  expect(withLayoutDefaults(oldLayout({ magnet: "strong", weakRange: 12, strongRange: 200, favoriteTools: { x: 140, y: 40, hidden: true } })))
    .toMatchObject({ magnet: "strong", weakRange: 12, strongRange: 200, favoriteTools: { x: 140, y: 40, hidden: true } });
  // The floating toolbar's place is clamped on screen when it moves; a save must still name a real place.
  expect(withLayoutDefaults(oldLayout({ favoriteTools: { x: 0, y: 0, hidden: false } })).favoriteTools).toEqual({ x: 0, y: 0, hidden: false });
  // A value another build wrote (or a hand-edited workspace) never reaches the panel.
  const corrupt = oldLayout({
    magnet: "hard" as unknown as Layout["magnet"],
    weakRange: -5,
    strongRange: Number.NaN,
    favoriteTools: { x: Number.NaN, y: 40, hidden: "yes" as unknown as boolean },
  });
  expect(withLayoutDefaults(corrupt)).toMatchObject({ magnet: "off", weakRange: 30, strongRange: 120, favoriteTools: { ...DEFAULT_FAVORITE_TOOLS } });
  expect(magnetOf("weak")).toBe("weak");
  expect(magnetOf(undefined)).toBe("off");
  expect(magnetRangeOf(0, 30)).toBe(0);
  expect(magnetRangeOf(Number.POSITIVE_INFINITY, 30)).toBe(30);
});

it("a dragged floating toolbar, the hide switch, the magnet and its ranges are written to the layout too", () => {
  setUi(PANEL, { favoriteTools: { x: 210, y: 96, hidden: false } });
  expect(store.getState().layouts[PANEL].favoriteTools).toEqual({ x: 210, y: 96, hidden: false });
  expect(store.getState().ui[PANEL].favoriteTools).toEqual({ x: 210, y: 96, hidden: false });

  setUi(PANEL, { favoriteTools: { ...store.getState().ui[PANEL].favoriteTools, hidden: true } });
  expect(store.getState().layouts[PANEL].favoriteTools.hidden).toBe(true);
  expect(store.getState().ui[PANEL].favoriteTools.hidden).toBe(true);

  setUi(PANEL, { magnet: "weak" });
  expect(store.getState().layouts[PANEL].magnet).toBe("weak");
  expect(store.getState().ui[PANEL].magnet).toBe("weak");

  setUi(PANEL, { weakRange: 18, strongRange: 160 });
  expect(store.getState().layouts[PANEL]).toMatchObject({ weakRange: 18, strongRange: 160 });
  expect(store.getState().ui[PANEL]).toMatchObject({ weakRange: 18, strongRange: 160 });
});

it("arming a tool stays out of the layout, so it marks nothing unsaved", () => {
  const layout = store.getState().layouts[PANEL];
  setUi(PANEL, { tool: "trendline" });
  expect(store.getState().ui[PANEL].tool).toBe("trendline");
  expect(store.getState().layouts[PANEL]).toBe(layout);
  setUi(PANEL, { tool: null });
  expect(store.getState().layouts[PANEL]).toBe(layout);
});

it("onlyActiveChanged separates a chart switch from every change the workspace saves", () => {
  const before = store.getState().layouts[PANEL];
  expect(onlyActiveChanged(before, { ...before, active: "c2" })).toBe(true);
  expect(onlyActiveChanged(before, { ...before })).toBe(true);
  expect(onlyActiveChanged(before, { ...before, magnet: "strong" })).toBe(false);
  expect(onlyActiveChanged(before, { ...before, weakRange: 12 })).toBe(false);
  expect(onlyActiveChanged(before, { ...before, strongRange: 200 })).toBe(false);
  expect(onlyActiveChanged(before, { ...before, favoriteTools: { ...DEFAULT_FAVORITE_TOOLS } })).toBe(false);
  expect(onlyActiveChanged(before, { ...before, arrangement: "2" })).toBe(false);
  expect(onlyActiveChanged(before, { ...before, favorites: { ...DEFAULT_FAVORITES, drawingTools: [] } })).toBe(false);
  expect(onlyActiveChanged(before, { ...before, lockedCharts: { c1: true } })).toBe(false);
  expect(onlyActiveChanged(before, { ...before, sync: { ...NO_SYNC, symbol: true } })).toBe(false);
});

it("captureState stores the kept UI with the layout, and the panel opens again at it", () => {
  const initialState = { version: 1, layout: oldLayout(), revisions: { c1: 7 } } as unknown as Json;
  setUi(PANEL, { favoriteTools: { x: 210, y: 96, hidden: false }, magnet: "strong", weakRange: 20, strongRange: 90 });

  const saved = panelStateOf(PANEL, initialState) as unknown as { version: number; layout: Layout; revisions: Record<string, number> };
  expect(saved.version).toBe(1);
  expect(saved.revisions).toEqual({ c1: 7 });
  expect(saved.layout).toMatchObject({ magnet: "strong", weakRange: 20, strongRange: 90, favoriteTools: { x: 210, y: 96, hidden: false } });

  // Reopening the panel (initialLayout → show → newPanelUi) starts the live UI at what was saved.
  const reopened = newPanelUi(withLayoutDefaults(saved.layout));
  expect(reopened).toMatchObject({ magnet: "strong", weakRange: 20, strongRange: 90, favoriteTools: { x: 210, y: 96, hidden: false } });

  // A panel that never showed keeps the state it was handed.
  expect(panelStateOf("gone", initialState)).toBe(initialState);
});

it("initialLayout fills the defaults in a workspace saved before the panel UI was kept", async () => {
  const layout = await initialLayout(openSavedPanel({ version: 1, layout: oldLayout(), revisions: { c1: 4 } } as unknown as Json));
  expect(layout.charts).toEqual(["c1"]);
  // A save from v0.3.0 (no magnet, no ranges, no floating toolbar place) runs with the defaults, and the panel UI it
  // opens with starts there.
  expect(layout).toMatchObject({ magnet: "off", weakRange: DEFAULT_WEAK_RANGE, strongRange: DEFAULT_STRONG_RANGE, favoriteTools: { ...DEFAULT_FAVORITE_TOOLS } });
  expect(newPanelUi(layout)).toMatchObject({ magnet: "off", favoriteTools: { ...DEFAULT_FAVORITE_TOOLS } });
  // What it was saved with still survives the fill.
  expect(layout.favorites).toEqual(DEFAULT_FAVORITES);
  expect(layout.active).toBe("c1");
});

it("dragging the floating toolbar, then saving, then opening the panel again keeps its place and the magnet", async () => {
  // This activation: the toolbar is dragged and the strong magnet turned on.
  setUi(PANEL, { favoriteTools: { x: 220, y: 84, hidden: false }, magnet: "strong", weakRange: 22, strongRange: 130 });
  // The workspace Save captures the panel.
  const saved = panelStateOf(PANEL, { version: 1, layout: oldLayout(), revisions: { c1: 4 } } as unknown as Json) as unknown as Json;
  // The program restarts and the panel opens from that save.
  const layout = await initialLayout(openSavedPanel(JSON.parse(JSON.stringify(saved)) as Json));
  expect(layout).toMatchObject({ magnet: "strong", weakRange: 22, strongRange: 130, favoriteTools: { x: 220, y: 84, hidden: false } });
  expect(newPanelUi(layout)).toMatchObject({ magnet: "strong", weakRange: 22, strongRange: 130, favoriteTools: { x: 220, y: 84, hidden: false } });

  // A panel saved with the toolbar hidden comes back hidden at the same place.
  seed(withLayoutDefaults(oldLayout({ favoriteTools: { x: 36, y: 52, hidden: true } })));
  const hidden = panelStateOf(PANEL, { version: 1, layout: oldLayout(), revisions: { c1: 4 } } as unknown as Json) as unknown as Json;
  const hiddenLayout = await initialLayout(openSavedPanel(JSON.parse(JSON.stringify(hidden)) as Json));
  expect(newPanelUi(hiddenLayout).favoriteTools).toEqual({ x: 36, y: 52, hidden: true });
});

it("a hidden floating toolbar comes back hidden, and a move while it is hidden keeps that", () => {
  seed(withLayoutDefaults(oldLayout({ favoriteTools: { x: 30, y: 40, hidden: true } })));
  const ui = newPanelUi(store.getState().layouts[PANEL]);
  expect(ui.favoriteTools.hidden).toBe(true);
  setUi(PANEL, { favoriteTools: { hidden: false, x: 30, y: 40 } });
  expect(store.getState().layouts[PANEL].favoriteTools).toEqual({ hidden: false, x: 30, y: 40 });
});
