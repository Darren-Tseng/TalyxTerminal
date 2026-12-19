import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { WorkspaceWindowController } from "./workspaceWindowController";

const { stash, bridge, runtime } = vi.hoisted(() => {
  const platform = {
    "workspace.list_open": vi.fn(async () => [] as unknown[]),
    "workspace.register_shell": vi.fn(async () => ({})),
    "workspace.open": vi.fn(async () => ({})),
  };
  const bridge = {
    onHostRestart: () => location.reload(),
    onReconnect: vi.fn(() => () => undefined),
    subscribe: vi.fn(async () => ({ close: vi.fn(async () => undefined) })),
  };
  return { stash: vi.fn(), bridge, platform, runtime: { platform, bridge, kernel: { displayed: { set: vi.fn() } }, ready: vi.fn(async () => undefined) } };
});
vi.mock("../kernel/runtime", () => ({ platformRuntime: () => runtime }));
vi.mock("./workspaceChanges", async original => ({
  ...await original<typeof import("./workspaceChanges")>(), stashUnsaved: stash, takeStash: () => Promise.resolve(null),
}));

let leaveHostRestartToHome: typeof import("./workspaceFrameState").leaveHostRestartToHome;
const frameLocation = Object.assign(new URL("http://127.0.0.1/?workspaceFrame=1&workspaceId=w1"), { reload: vi.fn() });
beforeAll(async () => {
  vi.stubGlobal("location", frameLocation);
  try { leaveHostRestartToHome = (await import("./workspaceFrameState")).leaveHostRestartToHome; } // opening a frame installs its bridge handler
  finally { vi.unstubAllGlobals(); }
});
afterEach(() => { vi.unstubAllGlobals(); stash.mockReset(); });

it("a workspace frame does not reload itself when the Host restarts: the home window keeps its work, then reloads", () => {
  vi.stubGlobal("location", frameLocation);
  const postMessage = vi.fn();
  vi.stubGlobal("window", { parent: { postMessage } });
  bridge.onHostRestart();
  expect(frameLocation.reload).not.toHaveBeenCalled();
  expect(postMessage).toHaveBeenCalledWith({ channel: "talyx-workspace-window", restart: true }, "http://127.0.0.1");
});

it.each(["failure", "timeout", "quota", "success"])("reload follows only confirmed workspace recovery: %s", async outcome => {
  vi.useFakeTimers();
  stash.mockReset();
  if (outcome === "quota") stash.mockRejectedValueOnce(new Error("QuotaExceededError"));
  const win = new EventTarget();
  const reload = vi.fn(), fail = vi.fn();
  vi.stubGlobal("window", win);
  vi.stubGlobal("location", { origin: "http://localhost", href: "http://localhost/", reload });
  const controller = new WorkspaceWindowController({ show: vi.fn(), close: vi.fn(), fail });
  const child = Object.assign(new EventTarget(), {
    postMessage: (data: { requestId: string; channel: string }) => {
      if (outcome === "timeout") return;
      const message = Object.assign(new Event("message"), { origin: location.origin, source: child,
        data: { ...data, ...(outcome === "failure" ? { error: "Cannot capture panel input" } : { recovery: { workspaceId: "w" } }) } });
      win.dispatchEvent(message);
    },
  });
  controller.frame("w", { contentWindow: child } as unknown as HTMLIFrameElement);
  try {
    let commit: (() => void) | undefined;
    if (outcome === "success") stash.mockReturnValueOnce(new Promise<void>(resolve => { commit = resolve; }));
    const restarted = controller.reloadKeepingUnsaved();
    await vi.runAllTimersAsync();
    if (commit) {
      expect(stash).toHaveBeenCalledWith([{ workspaceId: "w" }]);
      expect(reload).not.toHaveBeenCalled();
      commit();
    }
    await restarted;
    expect(stash).toHaveBeenCalledTimes(outcome === "success" || outcome === "quota" ? 1 : 0);
    expect(reload).toHaveBeenCalledTimes(outcome === "success" ? 1 : 0);
    expect(fail).toHaveBeenCalledTimes(outcome === "success" ? 0 : 1);
  } finally { vi.useRealTimers(); }
});

/** A home window with a fake window/location and a fresh controller; `start` is called by the test. */
function home(reload: ReturnType<typeof vi.fn>, fail: ReturnType<typeof vi.fn> = vi.fn()) {
  const win = new EventTarget() as EventTarget & { postMessage: ReturnType<typeof vi.fn> };
  win.postMessage = vi.fn();
  vi.stubGlobal("window", win);
  vi.stubGlobal("location", { origin: "http://localhost", href: "http://localhost/", reload });
  const sessionStorage = { setItem: vi.fn(), getItem: vi.fn(() => null), removeItem: vi.fn() };
  vi.stubGlobal("sessionStorage", sessionStorage);
  const controller = new WorkspaceWindowController({ show: vi.fn(), close: vi.fn(), fail });
  const dispatchMessage = (source: unknown, data: unknown) => {
    win.dispatchEvent(Object.assign(new Event("message"), { origin: "http://localhost", source, data }));
  };
  return { win, controller, dispatchMessage, sessionStorage, fail };
}

it("a forced restart forwarded by a workspace frame skips the stash wait, tells frames to allow leaving, and reloads once", () => {
  const reload = vi.fn();
  const { controller, dispatchMessage, sessionStorage } = home(reload);
  const child = Object.assign(new EventTarget(), { postMessage: vi.fn() });
  const allow = vi.fn();
  child.addEventListener("talyx:reload-stashed", allow);
  controller.frame("w", { contentWindow: child } as unknown as HTMLIFrameElement);
  const stop = controller.start();
  try {
    dispatchMessage(child, { channel: "talyx-workspace-window", restart: true, force: true });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(stash).not.toHaveBeenCalled();
    expect(allow).toHaveBeenCalledTimes(1);
    expect(child.postMessage).not.toHaveBeenCalled();
    expect(sessionStorage.setItem).toHaveBeenCalledWith("talyx:reload-place", "shell");
  } finally {
    stop();
    leaveHostRestartToHome(bridge);
  }
});

it("a safe restart forwarded by a workspace frame collects recovery state, stashes it, allows leaving, then reloads", async () => {
  const reload = vi.fn();
  const { controller, dispatchMessage } = home(reload);
  const child = Object.assign(new EventTarget(), {
    postMessage: (data: { channel: string; requestId: string; stash?: boolean }) => {
      if (data.stash) dispatchMessage(child, { channel: data.channel, requestId: data.requestId, recovery: { workspaceId: "w" } });
    },
  });
  const allow = vi.fn();
  child.addEventListener("talyx:reload-stashed", allow);
  controller.frame("w", { contentWindow: child } as unknown as HTMLIFrameElement);
  const stop = controller.start();
  try {
    dispatchMessage(child, { channel: "talyx-workspace-window", restart: true });
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(stash).toHaveBeenCalledWith([{ workspaceId: "w" }]);
    expect(allow).toHaveBeenCalledTimes(1);
  } finally {
    stop();
    leaveHostRestartToHome(bridge);
  }
});

it("forced reload recovers while a safe reload is still waiting for a frame that never answers", async () => {
  vi.useFakeTimers();
  try {
    const reload = vi.fn(), fail = vi.fn();
    const { controller } = home(reload, fail);
    const child = Object.assign(new EventTarget(), { postMessage: vi.fn() });
    const allow = vi.fn();
    child.addEventListener("talyx:reload-stashed", allow);
    controller.frame("w", { contentWindow: child } as unknown as HTMLIFrameElement);
    const safe = controller.reloadKeepingUnsaved();
    await vi.advanceTimersByTimeAsync(1000);
    expect(reload).not.toHaveBeenCalled();
    controller.reloadForced();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(allow).toHaveBeenCalledTimes(1);
    expect(stash).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10000);
    await safe;
    expect(reload).toHaveBeenCalledTimes(1);
    expect(fail).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
