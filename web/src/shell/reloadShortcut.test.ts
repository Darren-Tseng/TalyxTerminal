import { afterEach, describe, expect, it, vi } from "vitest";
import { installReloadShortcut, reloadShortcut, setReloadHandler, type ReloadKeyEvent } from "./reloadShortcut";
import { workspaceWindowChannel } from "./workspaceWindows";

interface KeyEvent extends ReloadKeyEvent {
  preventDefault: ReturnType<typeof vi.fn>;
  stopPropagation: ReturnType<typeof vi.fn>;
}

const press = (overrides: Partial<ReloadKeyEvent> = {}): KeyEvent => ({
  key: "r", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, repeat: false,
  preventDefault: vi.fn(), stopPropagation: vi.fn(), ...overrides,
});

interface Listener { type: string; listener: (event: unknown) => void; capture: boolean }

class FakeWindow {
  readonly listeners = new Set<Listener>();
  readonly parent: { postMessage: ReturnType<typeof vi.fn> };
  readonly location = { reload: vi.fn() };
  constructor(parent?: { postMessage: ReturnType<typeof vi.fn> }) { this.parent = parent ?? { postMessage: vi.fn() }; }
  addEventListener(type: string, listener: (event: unknown) => void, capture = false) {
    this.listeners.add({ type, listener, capture });
  }
  removeEventListener(type: string, listener: (event: unknown) => void, capture = false) {
    for (const entry of [...this.listeners]) {
      if (entry.type === type && entry.listener === listener && entry.capture === capture) this.listeners.delete(entry);
    }
  }
  press(event: KeyEvent) {
    for (const entry of [...this.listeners]) if (entry.type === "keydown") entry.listener(event);
  }
}

let win: FakeWindow;
let stop: (() => void) | undefined;

function install(options: { frame?: boolean; reload?: () => void } = {}): FakeWindow {
  win = new FakeWindow();
  vi.stubGlobal("window", win);
  vi.stubGlobal("location", { origin: "http://127.0.0.1", href: "http://127.0.0.1/" });
  stop = installReloadShortcut({ frame: options.frame ?? false, channel: workspaceWindowChannel, ...(options.reload ? { reload: options.reload } : {}) });
  return win;
}

afterEach(() => {
  stop?.();
  stop = undefined;
  setReloadHandler(null);
  vi.unstubAllGlobals();
});

describe("reloadShortcut", () => {
  it("matches Ctrl+R and Cmd+R as a safe reload, with the key matched case-insensitively", () => {
    expect(reloadShortcut(press())).toBe("safe");
    expect(reloadShortcut(press({ key: "R" }))).toBe("safe");
    expect(reloadShortcut(press({ ctrlKey: false, metaKey: true }))).toBe("safe");
    expect(reloadShortcut(press({ ctrlKey: false, metaKey: true, key: "R" }))).toBe("safe");
  });

  it("matches Ctrl+Shift+R and Cmd+Shift+R as a forced reload", () => {
    expect(reloadShortcut(press({ shiftKey: true }))).toBe("forced");
    expect(reloadShortcut(press({ shiftKey: true, key: "R" }))).toBe("forced");
    expect(reloadShortcut(press({ ctrlKey: false, metaKey: true, shiftKey: true }))).toBe("forced");
    expect(reloadShortcut(press({ ctrlKey: false, metaKey: true, shiftKey: true, key: "R" }))).toBe("forced");
  });

  it("ignores auto-repeat, Alt combinations and other keys or modifiers", () => {
    expect(reloadShortcut(press({ repeat: true }))).toBeNull();
    expect(reloadShortcut(press({ altKey: true }))).toBeNull();
    expect(reloadShortcut(press({ altKey: true, shiftKey: true }))).toBeNull();
    expect(reloadShortcut(press({ ctrlKey: false, metaKey: false }))).toBeNull();
    expect(reloadShortcut(press({ ctrlKey: false, metaKey: false, shiftKey: true }))).toBeNull();
    expect(reloadShortcut(press({ key: "s" }))).toBeNull();
    expect(reloadShortcut(press({ key: "F5" }))).toBeNull();
  });
});

describe("installReloadShortcut in the home window", () => {
  it("listens for keydown in the capture phase and removes the listener on cleanup", () => {
    const fake = install();
    expect([...fake.listeners]).toEqual([{ type: "keydown", listener: expect.any(Function), capture: true }]);
    stop?.();
    stop = undefined;
    expect(fake.listeners.size).toBe(0);
    fake.press(press());
    expect(fake.location.reload).not.toHaveBeenCalled();
  });

  it("hands Ctrl+R and Cmd+R to the registered controller and suppresses the default", () => {
    const fake = install();
    const handler = vi.fn();
    setReloadHandler(handler);
    const ctrl = press();
    fake.press(ctrl);
    expect(handler).toHaveBeenLastCalledWith("safe");
    expect(ctrl.preventDefault).toHaveBeenCalledTimes(1);
    expect(ctrl.stopPropagation).toHaveBeenCalledTimes(1);
    const cmd = press({ ctrlKey: false, metaKey: true, key: "R" });
    fake.press(cmd);
    expect(handler).toHaveBeenLastCalledWith("safe");
    expect(cmd.preventDefault).toHaveBeenCalledTimes(1);
    expect(cmd.stopPropagation).toHaveBeenCalledTimes(1);
    expect(fake.location.reload).not.toHaveBeenCalled();
  });

  it("hands Ctrl+Shift+R to the registered controller as a forced reload", () => {
    const fake = install();
    const handler = vi.fn();
    setReloadHandler(handler);
    const shifted = press({ shiftKey: true, key: "R" });
    fake.press(shifted);
    expect(handler).toHaveBeenLastCalledWith("forced");
    expect(shifted.preventDefault).toHaveBeenCalledTimes(1);
    expect(shifted.stopPropagation).toHaveBeenCalledTimes(1);
    fake.press(press({ ctrlKey: false, metaKey: true, shiftKey: true }));
    expect(handler).toHaveBeenLastCalledWith("forced");
    expect(fake.location.reload).not.toHaveBeenCalled();
  });

  it("leaves auto-repeat, Alt combinations and other keys to the page", () => {
    const fake = install();
    const handler = vi.fn();
    setReloadHandler(handler);
    for (const event of [
      press({ repeat: true }),
      press({ altKey: true }),
      press({ ctrlKey: false, metaKey: false }),
      press({ key: "s" }),
      press({ key: "F5" }),
    ]) {
      fake.press(event);
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(event.stopPropagation).not.toHaveBeenCalled();
    }
    expect(handler).not.toHaveBeenCalled();
    expect(fake.location.reload).not.toHaveBeenCalled();
  });

  it("reloads the page at once when no controller is registered, and after the controller stops", () => {
    const fake = install();
    const ctrl = press();
    fake.press(ctrl);
    expect(fake.location.reload).toHaveBeenCalledTimes(1);
    expect(ctrl.preventDefault).toHaveBeenCalledTimes(1);
    expect(ctrl.stopPropagation).toHaveBeenCalledTimes(1);

    const release = setReloadHandler(vi.fn());
    release();
    fake.press(press());
    expect(fake.location.reload).toHaveBeenCalledTimes(2);

    const forced = press({ shiftKey: true });
    fake.press(forced);
    expect(fake.location.reload).toHaveBeenCalledTimes(3);
    expect(forced.preventDefault).toHaveBeenCalledTimes(1);
  });

  it("replaces an earlier controller without its cleanup removing the newer one", () => {
    const fake = install();
    const first = vi.fn(), second = vi.fn();
    const releaseFirst = setReloadHandler(first);
    setReloadHandler(second);
    releaseFirst();
    fake.press(press());
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith("safe");
    expect(fake.location.reload).not.toHaveBeenCalled();
  });

  it("falls back to a plain reload when the controller throws or fails unexpectedly", async () => {
    const fake = install();
    setReloadHandler(() => { throw new Error("controller missing"); });
    fake.press(press());
    expect(fake.location.reload).toHaveBeenCalledTimes(1);

    setReloadHandler(() => Promise.reject(new Error("controller failed")));
    fake.press(press());
    await vi.waitFor(() => expect(fake.location.reload).toHaveBeenCalledTimes(2));
  });
});

describe("installReloadShortcut in a workspace frame", () => {
  it("forwards Ctrl+R to the home window instead of reloading the frame itself", () => {
    const fake = install({ frame: true });
    const handler = vi.fn();
    setReloadHandler(handler);
    const ctrl = press();
    fake.press(ctrl);
    expect(ctrl.preventDefault).toHaveBeenCalledTimes(1);
    expect(ctrl.stopPropagation).toHaveBeenCalledTimes(1);
    expect(fake.parent.postMessage).toHaveBeenCalledWith(
      { channel: workspaceWindowChannel, restart: true },
      "http://127.0.0.1",
    );
    expect(handler).not.toHaveBeenCalled();
    expect(fake.location.reload).not.toHaveBeenCalled();
  });

  it("forwards Ctrl+Shift+R and Cmd+Shift+R as a forced restart, with or without a handler", () => {
    const fake = install({ frame: true });
    const shifted = press({ shiftKey: true, key: "R" });
    fake.press(shifted);
    expect(shifted.preventDefault).toHaveBeenCalledTimes(1);
    expect(shifted.stopPropagation).toHaveBeenCalledTimes(1);
    expect(fake.parent.postMessage).toHaveBeenLastCalledWith(
      { channel: workspaceWindowChannel, restart: true, force: true },
      "http://127.0.0.1",
    );
    const cmd = press({ ctrlKey: false, metaKey: true, shiftKey: true });
    fake.press(cmd);
    expect(fake.parent.postMessage).toHaveBeenLastCalledWith(
      { channel: workspaceWindowChannel, restart: true, force: true },
      "http://127.0.0.1",
    );
    expect(fake.parent.postMessage).toHaveBeenCalledTimes(2);
    expect(fake.location.reload).not.toHaveBeenCalled();
  });

  it("does not forward ignored or repeated presses", () => {
    const fake = install({ frame: true });
    for (const event of [press({ repeat: true }), press({ altKey: true }), press({ key: "s" })]) {
      fake.press(event);
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(event.stopPropagation).not.toHaveBeenCalled();
    }
    expect(fake.parent.postMessage).not.toHaveBeenCalled();
  });
});
