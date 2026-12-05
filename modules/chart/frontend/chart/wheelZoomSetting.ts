/* Chart's mouse-wheel speed (Chart's setting wheelZoomSensitivity, Settings → Chart): the panel reads it from the platform
   for this workspace and follows it as it changes, so the wheel slows or speeds up without a reload. The last value read
   is kept, so a chart built later starts at the user's speed. */
import type { ModuleContext } from "@talyx/sdk";
import { DEFAULT_WHEEL_ZOOM, clampWheelZoom } from "../engine/chartViewScale";

interface SettingsAnswer { values?: Record<string, { value?: unknown }> }

let current = DEFAULT_WHEEL_ZOOM;

/** The wheel's speed the panel last read (Chart's default until the setting answers). */
export function wheelZoomSensitivity(): number { return current; }

/** The workspace's value, or the default when the read fails (the setting belongs to Chart and is always declared). */
async function read(ctx: ModuleContext, workspaceId: string): Promise<number> {
  try {
    const answer = await ctx.actions.call("platform.settings.read",
      { module: "chart", workspaceId, keys: ["wheelZoomSensitivity"] }) as SettingsAnswer;
    const raw = answer?.values?.wheelZoomSensitivity?.value;
    return typeof raw === "number" ? clampWheelZoom(raw) : DEFAULT_WHEEL_ZOOM;
  } catch {
    return DEFAULT_WHEEL_ZOOM;
  }
}

/** Applies the wheel's speed now and whenever the setting changes; the returned function stops following it. */
export function watchWheelZoom(ctx: ModuleContext, apply: (value: number) => void): () => void {
  let live = true;
  let close: (() => void) | null = null;
  const workspaceId = ctx.workspace.identity.get()?.workspaceId ?? "global";
  apply(current);
  const load = () => {
    void read(ctx, workspaceId).then(value => {
      if (!live) return;
      current = value;
      apply(value);
    });
  };
  load();
  void ctx.streams.subscribe("platform.settings.changes", {}, change => {
    const item = change as { module?: string; workspaceId?: string; keys?: string[] } | null;
    if (!item || item.module !== "chart") return;
    if (item.workspaceId !== workspaceId && item.workspaceId !== "global") return;
    if (item.keys && !item.keys.includes("wheelZoomSensitivity")) return;
    load();
  }).then(subscription => {
    if (!live) { void subscription.close(); return; }
    close = () => { void subscription.close(); };
  }, () => undefined);
  return () => {
    live = false;
    close?.();
  };
}
