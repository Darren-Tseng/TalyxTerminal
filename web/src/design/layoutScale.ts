/* Layout scale: how large the whole window's layout is drawn (Settings › General › Appearance).
   The value is the platform's global setting `layoutScale` (80–150%, 100% standard); this module only applies it.

   The desktop app is scaled by the window's own web view (WebView2 `ZoomFactor`): that is a real page zoom, so text
   and the chart's canvas stay crisp and `100dvh`-sized layouts keep fitting the window. A workspace frame inherits its
   window's zoom, so only the window a person looks at applies it (a detached workspace window is such a window too).
   In a plain browser (the dev preview) there is no such page-zoom API, so the document itself is zoomed with CSS as a
   close approximation. */
import { reportFrontendError } from "../applicationErrorDiagnostics";

export const LAYOUT_SCALE_SETTING = "layoutScale";
export const DEFAULT_LAYOUT_SCALE = 100;
export const MIN_LAYOUT_SCALE = 80;
export const MAX_LAYOUT_SCALE = 150;

/** The setting as the declaration bounds it: a whole percentage in range, anything else the default. */
export function clampLayoutScale(value: unknown): number {
  const number = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : DEFAULT_LAYOUT_SCALE;
  return Math.min(MAX_LAYOUT_SCALE, Math.max(MIN_LAYOUT_SCALE, number));
}

/** The desktop bridge when this document belongs to a window a person looks at (a workspace frame inherits its window). */
function desktopWindow(): { setZoom?: (factor: number) => Promise<unknown> } | undefined {
  if (typeof window === "undefined" || window.top !== window) return undefined;
  return (window as unknown as { talyxDesktop?: { setZoom?: (factor: number) => Promise<unknown> } }).talyxDesktop;
}

/** Whether this document itself takes the zoom (true for the window a person looks at). */
function scalesOwnDocument(): boolean {
  return typeof window === "undefined" || window.top === window;
}

let current = DEFAULT_LAYOUT_SCALE;

export function layoutScale(): number {
  return current;
}

/** Applies a value to this window; a workspace frame does nothing, because the window showing it scales it. */
export function applyLayoutScale(raw: unknown): number {
  const scale = clampLayoutScale(raw);
  current = scale;
  if (typeof document === "undefined" || !scalesOwnDocument()) return scale;
  const factor = scale / 100;
  const desktop = desktopWindow();
  if (desktop?.setZoom) {
    // The window's web view zooms the page itself; a failure there only leaves the window at its previous size.
    // A fallback applied before the desktop bridge arrived is removed, so the two never multiply.
    const root = document.documentElement;
    root.style.removeProperty("zoom");
    root.style.removeProperty("--tx-ui-scale");
    delete root.dataset.uiScale;
    void desktop.setZoom(factor).catch((error: unknown) => {
      reportFrontendError("bootstrap", error, { layoutScale: scale });
    });
    return scale;
  }
  // Dev preview in a plain browser: approximate the page zoom with CSS on the root. The scale variable lets the
  // full-window surfaces size themselves against the still-unscaled viewport units.
  const root = document.documentElement;
  root.style.setProperty("--tx-ui-scale", String(factor));
  if (scale === DEFAULT_LAYOUT_SCALE) {
    root.style.removeProperty("zoom");
    delete root.dataset.uiScale;
  } else {
    root.style.zoom = String(factor);
    root.dataset.uiScale = "";
  }
  return scale;
}

/** The standard size until the Host's value arrives. The desktop bridge is injected after the page starts, so the
    current value is applied again when it arrives, replacing the browser fallback the first apply may have used. */
export function initLayoutScale(): void {
  applyLayoutScale(DEFAULT_LAYOUT_SCALE);
  if (typeof window !== "undefined") window.addEventListener("talyx-desktop-ready", () => applyLayoutScale(current));
}

type Bridge = {
  call(name: string, input: unknown): Promise<unknown>;
  subscribe(name: string, params: unknown, callback: (item: unknown) => void): Promise<unknown>;
};

/** Follows the setting in this window; only a window a person looks at applies it (a workspace frame inherits it). */
export async function followLayoutScale(bridge: Bridge, workspaceId: string | null): Promise<void> {
  if (typeof document === "undefined" || !scalesOwnDocument()) return;
  const layer = workspaceId ?? "global";
  const read = async () => {
    const result = await bridge.call("platform.settings.read", {
      module: "platform",
      keys: [LAYOUT_SCALE_SETTING],
      workspaceId: layer,
    }) as { values: { layoutScale?: { value: unknown } } };
    applyLayoutScale(result.values.layoutScale?.value);
  };
  await bridge.subscribe("platform.settings.changes", {}, item => {
    const change = item as { module: string; workspaceId: string; keys: string[] };
    if (change.module === "platform" && change.keys.includes(LAYOUT_SCALE_SETTING)
      && (change.workspaceId === "global" || change.workspaceId === layer)) void read();
  });
  await read();
}
