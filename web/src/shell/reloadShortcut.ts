/* The window reload shortcut: Ctrl+R (Cmd+R on macOS) keeps every open workspace's unsaved work in this tab and
   reloads this top-level window; adding Shift reloads at once, skipping the wait for the frames' recovery state, so
   a workspace frame that does not answer cannot keep the window from reloading (a forced reload still asks the
   frames to allow leaving first). A workspace frame never reloads itself: it forwards the restart to its home
   window, which collects every frame and reloads the whole page once. The listener is installed by main.tsx outside
   React so it still works while a React error boundary or a failed bootstrap is showing. */

export type ReloadKind = "safe" | "forced";

/** Handles a reload request in this window; the home window's controller does this while it is running. */
export type ReloadHandler = (kind: ReloadKind) => void | Promise<void>;

let handler: ReloadHandler | null = null;

/** Sets the reload handler for this window; returns the cleanup that removes it again. */
export function setReloadHandler(next: ReloadHandler | null): () => void {
  handler = next;
  return () => { if (handler === next) handler = null; };
}

export type ReloadKeyEvent = Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey" | "repeat">;

/** Ctrl/Cmd+R is a safe reload and Ctrl/Cmd+Shift+R a forced one; auto-repeat and Alt combinations are left alone. */
export function reloadShortcut(event: ReloadKeyEvent): ReloadKind | null {
  if (event.repeat || event.altKey) return null;
  if (!event.ctrlKey && !event.metaKey) return null;
  if (event.key.toLowerCase() !== "r") return null;
  return event.shiftKey ? "forced" : "safe";
}

export interface ReloadShortcutOptions {
  /** Whether this window is an embedded workspace frame, which forwards the restart instead of reloading itself. */
  frame: boolean;
  /** The home window's workspace-message channel that a frame's restart is forwarded on. */
  channel: string;
  /** Reloads the page when no handler is registered (failed bootstrap, error boundary); defaults to location.reload(). */
  reload?: () => void;
}

/** Installs the reload shortcut on this window. The capture listener runs before the page's own handlers and
    prevents the browser or WebView default so one press reloads once. Returns the cleanup. */
export function installReloadShortcut(options: ReloadShortcutOptions): () => void {
  const reload = options.reload ?? (() => window.location.reload());
  const keydown = (event: KeyboardEvent) => {
    const kind = reloadShortcut(event);
    if (!kind) return;
    event.preventDefault();
    event.stopPropagation();
    if (options.frame) {
      window.parent.postMessage(
        { channel: options.channel, restart: true, ...(kind === "forced" ? { force: true } : {}) },
        location.origin,
      );
      return;
    }
    performReload(kind, reload);
  };
  window.addEventListener("keydown", keydown, true);
  return () => window.removeEventListener("keydown", keydown, true);
}

/** Runs the registered controller; without one, or if it fails unexpectedly, reloads the page at once. A stash
    failure is reported by the controller itself and keeps the window open; forced reload is the way out. */
function performReload(kind: ReloadKind, reload: () => void): void {
  if (!handler) { reload(); return; }
  try {
    const outcome = handler(kind);
    if (outcome && typeof (outcome as PromiseLike<void>).then === "function") {
      void Promise.resolve(outcome).catch(() => reload());
    }
  } catch {
    reload();
  }
}
