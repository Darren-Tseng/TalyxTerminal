import { t } from "../i18n";
/* Drawing settings (TradingView, opened by double-click): Style, Text, Coordinates and Visibility tabs in a small dialog
   that leaves the chart visible; changes show at once, Cancel puts the drawing back. Opened on the Text tab (a text tool
   just placed), the text starts focused and selected, so typing replaces it. */
import { useCallback, useEffect, useRef, useState } from "react";
import { TxButton, TxCheckbox, TxColorInput, TxDialog, TxField, TxSelect, TxSlider, TxTabs, type ModuleContext } from "@talyx/sdk";
import { chartEntry, commit, openOverlay, shownZone, useStore } from "../store";
import { factoryDrawingDefaults, hasDrawingDefaults, POSITION_TOOLS, withDrawingDefaults, withoutDrawingDefaults } from "../drawings/defaults";
import { overlayLevels, overlayTool } from "../drawings/registry";
import type { Drawing, DrawingStyle, OverlaySettings, TimeUnit, TimeframeBand } from "../drawings/types";
import {
  DEFAULT_VOLUME_PROFILE_DOWN_COLOR,
  DEFAULT_VOLUME_PROFILE_OPACITY,
  DEFAULT_VOLUME_PROFILE_POC_COLOR,
  DEFAULT_VOLUME_PROFILE_UP_COLOR,
  MAX_VOLUME_PROFILE_BINS,
} from "../drawings/volumeProfile";
import { zoneOffset } from "../engine/timeZone";
import { BRICK_TYPES, type Command } from "../wire";
import { chartColors } from "../engine/theme";
import { TemplateMenu } from "./TemplateMenu";
import { DocumentInput, DocumentTextarea } from "./DocumentField";

type Tab = "style" | "text" | "coordinates" | "visibility";
const LINE_STYLES = ["solid", "dashed", "dotted"] as const;
const FILLED = new Set(["rect", "rotated_rect", "ellipse", "triangle", "parallel_channel", "regression_trend", "flat_top_bottom", "gann_box", "date_range", "price_range", "date_price_range", "long_position", "short_position"]);
const EXTENDS = new Set(["trendline", "info_line", "extended_line", "trend_angle", "parallel_channel", "regression_trend", "fib", "fib_extension", "fib_channel"]);
const UNITS: { key: TimeUnit; label: string; max: number }[] = [
  { key: "minutes", label: t("Minutes"), max: 59 }, { key: "hours", label: t("Hours"), max: 24 }, { key: "days", label: t("Days"), max: 366 },
  { key: "weeks", label: t("Weeks"), max: 52 }, { key: "months", label: t("Months"), max: 12 },
];

/** How long a dragged slider's value waits before it reaches the chart. It is deliberately above a frame and far below
    one commit per pointer event: the preview still follows the thumb, the document is not flooded. The last move always
    goes, so the value the user let go of is the one saved. */
const SLIDER_COMMIT_MS = 70;

/** A bounded number set with a slider (an opacity): the thumb and the readout move with the pointer at once, while the
    chart is sent the value at most every SLIDER_COMMIT_MS. Letting go of the thumb, a key, the field or the dialog sends
    the last value at once, so what the user settled on is always the value saved. Once the document carries it, the
    slider follows the document again, so an undo or Cancel shows there too. */
function SliderField({ label, value, min, max, suffix, send }: {
  label: string; value: number; min: number; max: number; suffix?: string; send: (value: number) => void;
}) {
  const [local, setLocal] = useState<number | null>(null);
  const pending = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sendRef = useRef(send);
  sendRef.current = send;
  const flush = useCallback(() => {
    if (timer.current !== null) { clearTimeout(timer.current); timer.current = null; }
    const next = pending.current;
    pending.current = null;
    if (next !== null) sendRef.current(next);
  }, []);
  const change = useCallback((next: number) => {
    setLocal(next);
    pending.current = next;
    timer.current ??= setTimeout(flush, SLIDER_COMMIT_MS);
  }, [flush]);
  useEffect(() => () => { if (timer.current !== null) clearTimeout(timer.current); }, []);
  useEffect(() => {
    if (local === null || pending.current !== null) return;
    if (Math.abs(value - local) < 1e-6) { setLocal(null); return; }
    // The document settled somewhere else (a value clamped, an undo, a template applied): follow it rather than
    // keeping a draft that would ignore every later document change.
    const wait = setTimeout(() => { if (pending.current === null) setLocal(null); }, 300);
    return () => clearTimeout(wait);
  }, [value, local]);
  return <TxField label={label} layout="inline">
    <TxSlider aria-label={label} value={local ?? value} min={min} max={max} suffix={suffix} onValueChange={change}
      onPointerUp={flush} onPointerCancel={flush} onKeyUp={flush} onBlur={flush} />
  </TxField>;
}

export function DrawingSettings({ ctx, panelId, chartId, drawingId, tab: opened }: { ctx: ModuleContext; panelId: string; chartId: string; drawingId: string; tab?: "text" }) {
  const drawing = useStore(state => { const chart = state.charts[chartId]?.chart; return chart?.document.drawings[chart.drawingGroup]?.find(item => item.id === drawingId); });
  const zone = useStore(state => shownZone(state.charts[chartId]));
  const bricks = useStore(state => BRICK_TYPES.includes(state.charts[chartId]?.chart?.document.chartType ?? "candles"));
  // The look the tool's new drawings will start with: `display.drawingDefaults` (free JSON, so it is undoable and travels
  // with a chart template). The factory constants are the fallback, not a template: they never join the template list.
  const display = useStore(state => state.charts[chartId]?.chart?.document.display);
  const original = useRef(drawing);
  const originalDisplay = useRef(display);
  const [tab, setTab] = useState<Tab>(opened ?? "style");
  const close = () => openOverlay(panelId, null);
  if (!drawing) return null;
  const tool = overlayTool(drawing.tool);
  /** The fill opacity a tool shows before one is chosen; the volume profile's histogram is its default fill. */
  const defaultFillOpacity = drawing.tool === "volume_profile" ? DEFAULT_VOLUME_PROFILE_OPACITY : 0.2;
  /** `field`: a typed field, whose keystrokes waiting to be sent fold into one change. */
  const update = (patch: Partial<Pick<Drawing, "points" | "text" | "style" | "settings" | "visibility">>, field?: string) =>
    void commit(ctx, chartId, [{ type: "drawing.update", id: drawingId, patch }], field === undefined ? undefined : `${drawingId}.${field}`);
  /** The tool's look becomes what the user settled on: the next drawing of that tool starts like this one. One revision
      with the drawing change, so undo takes both back together. */
  const look = (style: DrawingStyle, settings: OverlaySettings): Command => ({
    type: "display.update",
    patch: { drawingDefaults: withDrawingDefaults(chartEntry(chartId)?.chart?.document.display, drawing.tool, { style, settings }) },
  });
  const refine = (patch: Partial<Pick<Drawing, "style" | "settings">>, next: DrawingStyle, settings: OverlaySettings, field?: string) =>
    void commit(ctx, chartId, [{ type: "drawing.update", id: drawingId, patch }, look(next, settings)], field === undefined ? undefined : `${drawingId}.${field}`);
  const style = (change: DrawingStyle) => { const next = { ...drawing.style, ...change }; refine({ style: next }, next, drawing.settings); };
  const styleField = (change: DrawingStyle, field: string) => { const next = { ...drawing.style, ...change }; refine({ style: next }, next, drawing.settings, field); };
  const settings = (change: OverlaySettings) => { const next = { ...drawing.settings, ...change }; refine({ settings: next }, drawing.style, next); };
  /** Restore this tool's factory look: drop the remembered look and put the drawing back on the constants. */
  const restoreDefaults = () => {
    const factory = factoryDrawingDefaults(drawing.tool);
    const remaining = withoutDrawingDefaults(chartEntry(chartId)?.chart?.document.display, drawing.tool);
    void commit(ctx, chartId, [
      { type: "drawing.update", id: drawingId, patch: { style: factory.style, settings: factory.settings } },
      // An empty map is dropped (a null patch value removes the key), so no tool remembers a look that is the factory one.
      { type: "display.update", patch: { drawingDefaults: Object.keys(remaining).length ? remaining : null } },
    ]);
  };
  const cancel = () => {
    const before = original.current!;
    const commands: Command[] = [];
    const keys = ["points", "text", "style", "settings", "visibility"] as const;
    if (keys.some(key => JSON.stringify(before[key]) !== JSON.stringify(drawing[key]))) commands.push({ type: "drawing.update", id: drawingId, patch: Object.fromEntries(keys.map(key => [key, before[key]])) });
    // Cancel also forgets the look the dialog remembered on the way, so a cancelled edit changes nothing.
    if (JSON.stringify(originalDisplay.current?.drawingDefaults) !== JSON.stringify(display?.drawingDefaults)) {
      commands.push({ type: "display.update", patch: { drawingDefaults: originalDisplay.current?.drawingDefaults ?? null } });
    }
    if (commands.length) void commit(ctx, chartId, commands);
    close();
  };
  const wall = (ms: number) => new Date(ms + zoneOffset(zone, ms)).toISOString().slice(0, 16);
  const fromWall = (text: string) => { const ms = Date.parse(`${text}:00Z`); return ms - zoneOffset(zone, ms); };
  const levels = tool.levels ? overlayLevels(drawing.tool, drawing.settings.levels) : [];
  const tabs: { value: Tab; label: string }[] = [{ value: "style", label: t("Style") }, ...(tool.textMode !== "none" && tool.textMode !== "generated" ? [{ value: "text" as const, label: t("Text") }] : []),
    { value: "coordinates", label: t("Coordinates") }, { value: "visibility", label: t("Visibility") }];
  return <TxDialog open dim={false} onOpenChange={open => { if (!open) cancel(); }} title={tool.label} draggable
    footer={<>
      {/* A drawing template is one tool's look: style and settings, not its points or text. */}
      <TemplateMenu ctx={ctx} chartId={chartId} kind="drawing" matches={template => template.content.tool === drawing.tool}
        content={() => ({ tool: drawing.tool, style: drawing.style, settings: drawing.settings })}
        apply={content => { const nextStyle = content.style as DrawingStyle, nextSettings = content.settings as OverlaySettings; refine({ style: nextStyle, settings: nextSettings }, nextStyle, nextSettings); }} />
      {/* Back to the factory look of this tool (only offered once the tool has a remembered look). */}
      <TxButton size="sm" disabled={!hasDrawingDefaults(display, drawing.tool)} onClick={restoreDefaults}>{t("Restore defaults")}</TxButton>
      <span className="chart-tb-spacer" /><TxButton size="sm" onClick={cancel}>{t("Cancel")}</TxButton><TxButton size="sm" variant="primary" onClick={close}>{t("Ok")}</TxButton></>}>
    <TxTabs value={tab} onChange={setTab} label={t("Drawing settings")} options={tabs} />
    <div className="chart-form chart-settings-form">
      {tab === "style" && <>
        <TxField label={t("Line")} layout="inline"><div className="chart-style-row">
          <TxColorInput aria-label={t("Line color")} value={drawing.style.color ?? chartColors().series[0]} onValueChange={color => style({ color })} />
          <TxSelect aria-label={t("Line width")} value={String(drawing.style.lineWidth ?? 2)} onChange={event => style({ lineWidth: Number(event.target.value) })}>
            {[1, 2, 3, 4].map(width => <option key={width} value={width}>{width}{t("px")}</option>)}
          </TxSelect>
          <TxSelect aria-label={t("Line style")} value={drawing.style.lineStyle ?? "solid"} onChange={event => style({ lineStyle: event.target.value as DrawingStyle["lineStyle"] })}>
            {LINE_STYLES.map(item => <option key={item} value={item}>{{ solid: t("Solid"), dashed: t("Dashed"), dotted: t("Dotted") }[item]}</option>)}
          </TxSelect>
        </div></TxField>
        {FILLED.has(drawing.tool) && <>
          <TxField label={t("Background")} layout="inline">
            <TxColorInput aria-label={t("Background color")} value={drawing.style.fillColor ?? ""} onValueChange={fillColor => style({ fillColor })} />
          </TxField>
          <SliderField label={t("Background opacity")} suffix="%" value={Math.round((drawing.style.fillOpacity ?? defaultFillOpacity) * 100)} min={0} max={100}
            send={percent => styleField({ fillOpacity: percent / 100 }, "fillOpacity")} />
        </>}
        {drawing.tool === "volume_profile" && <>
          {/* No upper bound the user has to fight: the field only keeps the rows at least one, and the profile's own
              defensive ceiling stops an absurd number from freezing the canvas. */}
          <TxField label={t("Row size")} layout="inline"><DocumentInput numeric type="number" aria-label={t("Row size")} min={1}
            max={MAX_VOLUME_PROFILE_BINS} value={String(drawing.settings.volumeProfileBins ?? 24)}
            onValue={text => { const value = Number(text); if (text !== "" && Number.isFinite(value)) settings({ volumeProfileBins: Math.min(MAX_VOLUME_PROFILE_BINS, Math.max(1, Math.round(value))) }); }} /></TxField>
          <SliderField label={t("Value area volume %")} suffix="%" value={drawing.settings.volumeProfileValueArea ?? 70} min={1} max={100}
            send={value => settings({ volumeProfileValueArea: value })} />
          <SliderField label={t("Histogram opacity")} suffix="%" value={Math.round((drawing.settings.volumeProfileOpacity ?? drawing.style.fillOpacity ?? defaultFillOpacity) * 100)} min={0} max={100}
            send={percent => settings({ volumeProfileOpacity: percent / 100 })} />
          <TxField label={t("Up volume")} layout="inline">
            <TxColorInput aria-label={t("Up volume color")} value={drawing.settings.volumeProfileUpColor ?? DEFAULT_VOLUME_PROFILE_UP_COLOR} onValueChange={color => settings({ volumeProfileUpColor: color })} />
          </TxField>
          <TxField label={t("Down volume")} layout="inline">
            <TxColorInput aria-label={t("Down volume color")} value={drawing.settings.volumeProfileDownColor ?? DEFAULT_VOLUME_PROFILE_DOWN_COLOR} onValueChange={color => settings({ volumeProfileDownColor: color })} />
          </TxField>
          <TxField label={t("POC")} layout="inline">
            <TxColorInput aria-label={t("POC color")} value={drawing.settings.volumeProfilePocColor ?? DEFAULT_VOLUME_PROFILE_POC_COLOR} onValueChange={color => settings({ volumeProfilePocColor: color })} />
          </TxField>
        </>}
        {EXTENDS.has(drawing.tool) && <div className="chart-style-row">
          <TxCheckbox label={t("Extend left")} checked={drawing.settings.extendLeft === true} onCheckedChange={extendLeft => settings({ extendLeft })} />
          <TxCheckbox label={t("Extend right")} checked={drawing.settings.extendRight === true} onCheckedChange={extendRight => settings({ extendRight })} />
        </div>}
        {POSITION_TOOLS.has(drawing.tool) && <>
          <TxField label={t("Text position")} layout="inline">
            <TxSelect aria-label={t("Text position")} value={drawing.settings.textPosition ?? "right"}
              onChange={event => settings({ textPosition: event.target.value as "left" | "center" | "right" })}>
              {[{ value: "left", label: t("Left") }, { value: "center", label: t("Center") }, { value: "right", label: t("Right") }]
                .map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
            </TxSelect>
          </TxField>
          <div className="chart-style-row">
            <TxCheckbox label={t("Show border")} checked={drawing.settings.showBorder !== false} onCheckedChange={showBorder => settings({ showBorder })} />
            <TxCheckbox label={t("Show cost")} checked={drawing.settings.showCost !== false} onCheckedChange={showCost => settings({ showCost })} />
            {/* Entry, Target and Stop prices (the position's own text), separate from the statistics line. */}
            <TxCheckbox label={t("Prices")} checked={drawing.settings.showPriceLabels === true} onCheckedChange={showPriceLabels => settings({ showPriceLabels })} />
          </div>
        </>}
        {levels.length > 0 && <>
          <div className="chart-style-row">
            <TxCheckbox label={t("Prices")} checked={drawing.settings.showPrices !== false} onCheckedChange={showPrices => settings({ showPrices })} />
            <TxCheckbox label={t("Levels")} checked={drawing.settings.showLevels !== false} onCheckedChange={showLevels => settings({ showLevels })} />
            <TxCheckbox label={t("Background")} checked={drawing.settings.showBackground !== false} onCheckedChange={showBackground => settings({ showBackground })} />
            <TxCheckbox label={t("Reverse")} checked={drawing.settings.reverse === true} onCheckedChange={reverse => settings({ reverse })} />
          </div>
          <div className="chart-levels">
            {levels.map(value => {
              const own = drawing.settings.levelStyles?.find(item => item.value === value);
              const setLevel = (change: { visible?: boolean; color?: string }) => settings({ levelStyles: [
                ...(drawing.settings.levelStyles ?? []).filter(item => item.value !== value), { ...own, value, ...change }] });
              return <div key={value} className="chart-style-row">
                <TxCheckbox label={String(value)} checked={own?.visible !== false} onCheckedChange={visible => setLevel({ visible })} />
                <TxColorInput aria-label={t("Level {value} color", { value })} value={own?.color ?? drawing.style.color ?? ""} onValueChange={color => setLevel({ color })} />
              </div>;
            })}
          </div>
        </>}
      </>}
      {tab === "text" && <>
        {/* An emptied text removes it; a tool that needs text keeps its last one until the user types again. */}
        <DocumentTextarea aria-label={t("Text")} value={drawing.text ?? ""} rows={4} data-autofocus={opened === "text" || undefined}
          onFocus={opened === "text" ? event => event.currentTarget.select() : undefined}
          onValue={text => { if (text || tool.textMode !== "required") update({ text: text || null }, "text"); }} />
        <div className="chart-style-row">
          <TxColorInput aria-label={t("Text color")} value={drawing.style.textColor ?? drawing.style.color ?? ""} onValueChange={textColor => style({ textColor })} />
          <TxSelect aria-label={t("Font size")} value={String(drawing.style.fontSize ?? 14)} onChange={event => style({ fontSize: Number(event.target.value) })}>
            {[10, 11, 12, 14, 16, 20, 24, 28, 32, 40].map(size => <option key={size} value={size}>{size}</option>)}
          </TxSelect>
          <TxCheckbox label={t("Bold")} checked={drawing.style.fontWeight === 600} onCheckedChange={bold => style({ fontWeight: bold ? 600 : 400 })} />
          <TxCheckbox label={t("Italic")} checked={drawing.style.fontStyle === "italic"} onCheckedChange={italic => style({ fontStyle: italic ? "italic" : "normal" })} />
        </div>
      </>}
      {tab === "coordinates" && drawing.points.map((point, index) => <TxField key={index} label={`#${index + 1}`} layout="inline"><div className="chart-style-row">
        <DocumentInput numeric type="number" aria-label={t("Point {value} price", { value: index + 1 })} value={String(point.price)} step="any"
          onValue={text => { const price = Number(text); if (text !== "" && Number.isFinite(price)) update({ points: drawing.points.map((item, at) => at === index ? { ...item, price } : item) }, `price${index}`); }} />
        {bricks ? <DocumentInput numeric type="number" aria-label={t("Point {value} brick", { value: index + 1 })} value={String(point.time)} step={1}
          onValue={text => { if (text !== "") update({ points: drawing.points.map((item, at) => at === index ? { ...item, time: Math.round(Number(text)) } : item) }, `time${index}`); }} />
        : <DocumentInput type="datetime-local" aria-label={t("Point {value} time", { value: index + 1 })} value={wall(point.time)}
          onValue={text => { if (text) update({ points: drawing.points.map((item, at) => at === index ? { ...item, time: fromWall(text) } : item) }, `time${index}`); }} />}
      </div></TxField>)}
      {tab === "visibility" && UNITS.map(({ key: unit, label, max }) => {
        const band: TimeframeBand = drawing.visibility[unit] ?? { enabled: true, from: 1, to: max };
        const set = (change: Partial<TimeframeBand>, field?: string) => update({ visibility: { ...drawing.visibility, [unit]: { ...band, ...change } } }, field);
        return <div key={unit} className="chart-style-row">
          <TxCheckbox label={label} checked={band.enabled} onCheckedChange={enabled => set({ enabled })} />
          <DocumentInput numeric type="number" aria-label={t("{label} from", { label })} min={1} max={max} value={String(band.from)} disabled={!band.enabled} onValue={text => { if (text !== "") set({ from: Number(text) }, `${unit}.from`); }} />
          <DocumentInput numeric type="number" aria-label={t("{label} to", { label })} min={1} max={max} value={String(band.to)} disabled={!band.enabled} onValue={text => { if (text !== "") set({ to: Number(text) }, `${unit}.to`); }} />
        </div>;
      })}
    </div>
  </TxDialog>;
}
