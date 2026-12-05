import { describe, expect, it } from "vitest";
import type { Alert, Condition, Operand } from "../wire";
import { linesFromAlerts, withPrice } from "./alertLines";

const price: Operand = { kind: "price", field: "close" };
const value = (amount: number): Operand => ({ kind: "value", value: amount });
const indicator = (output: string): Operand => ({ kind: "indicator", definition: { source: "builtin", id: "rsi" }, params: {}, output });

const target = (instrumentId: string) => ({ kind: "series", instrument: { instrumentId }, series: { timeframe: "1m" } }) as unknown as Alert["target"];
const crossing = (amount: number): Condition => ({ left: price, op: "crossing", right: value(amount) });

const alert = (id: string, conditions: Condition[], overrides: Partial<Alert> = {}): Alert => ({
  id, revision: 3, state: "active", createdAt: 0, fireCount: 0, outdated: false,
  target: target("binance:BTCUSDT"), conditions, frequency: "once", expiresAt: null, message: `alert ${id}`, name: null,
  channels: { toast: true, sound: true, mobile: false }, ...overrides,
});

describe("a chart's alert lines", () => {
  it("takes one line per price from active alerts on the symbol that compare its price with a value", () => {
    const lines = linesFromAlerts([
      alert("a", [crossing(100)]),
      alert("b", [crossing(100)]),
      alert("c", [crossing(110)]),
      alert("paused", [crossing(120)], { state: "paused" }),
      alert("other", [crossing(130)], { target: target("binance:ETHUSDT") }),
      alert("indicator", [{ left: indicator("rsi"), op: "greater", right: value(70) }]),
      alert("drawing", [{ left: { kind: "drawing", chartId: "chart", drawingId: "d1" }, op: "crossing", right: price }]),
      alert("watchlist", [crossing(140)], { target: { kind: "watchlist", watchlistId: "w", timeframe: "1m" } }),
    ], "binance:BTCUSDT");
    // The same price from two alerts is one line (the first); other symbols, states, targets and non-price conditions are not.
    expect(lines).toEqual([
      { key: "a:100", alertId: "a", price: 100, draggable: true },
      { key: "c:110", alertId: "c", price: 110, draggable: true },
    ]);
  });

  it("keeps an alert with several price values on the chart but not draggable", () => {
    const channel = alert("channel", [{ left: price, op: "entering_channel", right: value(90), right2: value(110) }]);
    expect(linesFromAlerts([channel], "binance:BTCUSDT")).toEqual([
      { key: "channel:90", alertId: "channel", price: 90, draggable: false },
      { key: "channel:110", alertId: "channel", price: 110, draggable: false },
    ]);
    expect(linesFromAlerts([alert("two", [crossing(100), crossing(120)])], "binance:BTCUSDT")).toEqual([
      { key: "two:100", alertId: "two", price: 100, draggable: false },
      { key: "two:120", alertId: "two", price: 120, draggable: false },
    ]);
  });

  it("gives every line of one alert its own key (the settings button and the drag are per line)", () => {
    const channel = alert("channel", [
      { left: price, op: "entering_channel", right: value(90), right2: value(110) },
      crossing(130),
    ]);
    const lines = linesFromAlerts([channel], "binance:BTCUSDT");
    expect(lines.map(line => line.key)).toEqual(["channel:90", "channel:110", "channel:130"]);
    expect(new Set(lines.map(line => line.key)).size).toBe(3);
    // One alert owns them all: every button opens the same edit dialog, and none of the lines drags.
    expect(lines.every(line => line.alertId === "channel" && !line.draggable)).toBe(true);
  });

  it("lists the price line of an alert that also watches an indicator output, without dragging it", () => {
    const mixed = alert("mixed", [crossing(100), { left: indicator("rsi"), op: "greater", right: value(70) }]);
    // Two values in the alert: a drag has no one value it could mean.
    expect(linesFromAlerts([mixed], "binance:BTCUSDT")).toEqual([{ key: "mixed:100", alertId: "mixed", price: 100, draggable: false }]);
  });

  it("gives a shared price to the alert that can be dragged", () => {
    const lines = linesFromAlerts([
      alert("multi", [crossing(100), crossing(100)]),
      alert("single", [crossing(100)]),
    ], "binance:BTCUSDT");
    expect(lines).toEqual([{ key: "single:100", alertId: "single", price: 100, draggable: true }]);
  });
});

describe("dragging an alert line", () => {
  it("moves the alert's one price value and keeps the rest of its spec", () => {
    const original = alert("a", [crossing(100), { left: indicator("rsi"), op: "moving_up", amount: 5, bars: 3 }], {
      revision: 7, frequency: "once_per_bar", expiresAt: 1_900_000_000_000, message: "custom", name: "named",
      channels: { toast: false, sound: true, mobile: true },
    });
    const update = withPrice(original, 123.5)!;
    expect(update.alertId).toBe("a");
    expect(update.revision).toBe(7);
    expect(update.spec.conditions[0]).toMatchObject({ left: price, op: "crossing", right: { kind: "value", value: 123.5 } });
    // Everything else is the alert's own (an update sends the whole spec).
    expect(update.spec.conditions[1]).toEqual(original.conditions[1]);
    expect(update.spec.target).toEqual(original.target);
    expect(update.spec.frequency).toBe("once_per_bar");
    expect(update.spec.expiresAt).toBe(1_900_000_000_000);
    expect(update.spec.message).toBe("custom");
    expect(update.spec.name).toBe("named");
    expect(update.spec.channels).toEqual(original.channels);
  });

  it("leaves the alert it was given unchanged", () => {
    const original = alert("a", [crossing(100)]);
    const update = withPrice(original, 101)!;
    expect(original.conditions[0].right).toEqual({ kind: "value", value: 100 });
    expect(update.spec.conditions[0]).not.toBe(original.conditions[0]);
  });

  it("has no single price to move for several values or none", () => {
    expect(withPrice(alert("channel", [{ left: price, op: "entering_channel", right: value(90), right2: value(110) }]), 100)).toBeNull();
    expect(withPrice(alert("drawing", [{ left: price, op: "crossing", right: price }]), 100)).toBeNull();
  });
});
