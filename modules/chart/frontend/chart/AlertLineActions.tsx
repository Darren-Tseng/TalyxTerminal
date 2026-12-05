import { useEffect, useMemo, useRef } from "react";
/* The settings button on each alert line's price label: it opens the alert in the alert dialog (TradingView's gear
   beside the scale's alert label). The chart moves the buttons every frame - the labels move with the price scale - so
   React renders a button per alert and the frame loop only writes its place; nothing is set on the store per frame. */
import { TxIconButton } from "@talyx/sdk";
import { t } from "../i18n";
import { linesFromAlerts } from "../engine/alertLines";
import type { PaneRect } from "../engine/paneLayout";
import { openOverlay, useStore } from "../store";
import type { ChartBinding } from "./binding";

/** How far inside the plot's right edge the button sits, left of the price label (and of the axis' width). */
const GAP = 6;

export function AlertLineActions({ panelId, chartId, binding, pane }: { panelId: string; chartId: string; binding: () => ChartBinding | null; pane?: PaneRect }) {
  const alerts = useStore(state => state.alerts);
  const instrumentId = useStore(state => state.charts[chartId]?.chart?.document.instrument.instrumentId ?? null);
  const symbol = useStore(state => state.charts[chartId]?.chart?.document.instrument.displaySymbol ?? "");
  const lines = useMemo(() => instrumentId ? linesFromAlerts(Object.values(alerts), instrumentId) : [], [alerts, instrumentId]);
  const host = useRef<HTMLDivElement>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  // The frame loop keeps its own copies: the pane moves without a render (a separator drag), and the binding identity
  // changes on every ChartCell render while the loop itself must not restart.
  const area = useRef(pane);
  area.current = pane;
  const bind = useRef(binding);
  bind.current = binding;
  const hasLines = lines.length > 0;
  useEffect(() => {
    const found = new Map<string, HTMLButtonElement>();
    for (const button of host.current?.querySelectorAll<HTMLButtonElement>("[data-alert-key]") ?? []) found.set(button.dataset.alertKey!, button);
    buttons.current = found;
  }, [lines]);
  useEffect(() => {
    // No alert lines, no loop: a chart with none costs nothing per frame.
    if (!hasLines) return;
    let frame = 0;
    const place = () => {
      frame = requestAnimationFrame(place);
      const view = bind.current()?.view, pane = area.current;
      if (!view || !pane) return;
      const positions = new Map<string, number | null>(view.alertLinePositions().map(line => [line.key, line.y] as const));
      const axis = view.axisWidth(), side = view.side;
      for (const [key, button] of buttons.current) {
        const y = positions.get(key);
        const visible = y !== null && y !== undefined && y >= 0 && y <= pane.height;
        button.style.visibility = visible ? "visible" : "hidden";
        button.style.pointerEvents = visible ? "auto" : "none";
        if (!visible) continue;
        button.style.top = `${pane.top + y}px`;
        button.style[side] = `${axis + GAP}px`;
        button.style[side === "right" ? "left" : "right"] = "auto";
      }
    };
    frame = requestAnimationFrame(place);
    return () => cancelAnimationFrame(frame);
  }, [hasLines]);
  if (!instrumentId) return null;
  return <div ref={host} style={{ position: "absolute", inset: 0, zIndex: 3, pointerEvents: "none" }}>
    {lines.map(line => <TxIconButton key={line.key} data-alert-key={line.key} size="sm" icon="settings" className="tx-glass"
      label={t("Edit alert on {symbol} at {price}", { symbol, price: line.price })}
      style={{ position: "absolute", visibility: "hidden", pointerEvents: "none", width: 18, height: 18, padding: 0, transform: "translateY(-50%)", borderRadius: "var(--tx-radius-xs)", color: "var(--tx-text-2)" }}
      onClick={() => openOverlay(panelId, { kind: "alert", chartId, alertId: line.alertId })} />)}
  </div>;
}
