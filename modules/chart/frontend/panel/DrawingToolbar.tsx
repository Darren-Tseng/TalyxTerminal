import { t } from "../i18n";
/* The left drawing toolbar (TradingView): the cursor, then one button per tool group showing the last tool used (its
   arrow opens the group); below, magnet, keep drawing, lock all, hide all and remove. */
import { useState, type ReactNode } from "react";
import { TxButton, TxIcon, TxIconButton, TxMenu, TxPopover, TxTooltip, type ModuleContext } from "@talyx/sdk";
import { OVERLAY_GROUPS, OVERLAY_TOOL_REGISTRY, type OverlayGroup, type OverlayType } from "../drawings/registry";
import { DEFAULT_FAVORITES, commit, removeObjects, setLayout, setUi, toggleFavorite, useStore } from "../store";
import { BRICK_TYPES, PRICE_PANE, type CursorMode } from "../wire";
import { CURSOR_MODES, cursorModeOf } from "../engine/chartViewScale";
import { crossMenuItem, cursorModeMenuItem, eraserMenuItem, highlighterMenuItem, longPressMenuItem } from "../chart/cursorMenu";
import { DrawingToolGlyph } from "../chart/icons";
import { isOverlayTool } from "../chart/FavoriteTools";

const GROUP_NAMES: Record<OverlayGroup, string> = {
  lines: t("Lines"), channels: t("Channels and pitchforks"), fib_gann: t("Fibonacci and Gann"), geometry: t("Shapes and brushes"),
  annotation: t("Text and notes"), patterns: t("Patterns"), measurement_position: t("Prediction and measurement"),
  volume: t("Volume"),
};
/** TradingView's shortcuts for the tools that have one. */
export const TOOL_SHORTCUTS: Partial<Record<OverlayType, string>> = { trendline: "Alt+T", hline: "Alt+H", vline: "Alt+V", fib: "Alt+F", rect: "Alt+Shift+R", cross_line: "Alt+C" };

/** The cursor menu's icons: the same 18px line glyphs as Chart's other tool icons (horizontal/vertical get a centre dot). */
function CursorGlyph({ mode }: { mode: CursorMode }) {
  const paths: Record<CursorMode, ReactNode> = {
    crosshair: <path d="M9 2v14M2 9h14" />,
    horizontal: <><path d="M2 9h14" /><circle cx="9" cy="9" r="1.4" fill="currentColor" stroke="none" /></>,
    vertical: <><path d="M9 2v14" /><circle cx="9" cy="9" r="1.4" fill="currentColor" stroke="none" /></>,
    dot: <><path d="M9 2v5M9 11v5M2 9h5M11 9h5" /><circle cx="9" cy="9" r="1" /></>,
    arrow: <path d="m4 3 10 5-4.5 1.5L8 14z" />,
  };
  return <svg aria-hidden="true" fill="none" height="18" viewBox="0 0 18 18" width="18" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.4">{paths[mode]}</svg>;
}

function EraserGlyph() {
  return <svg aria-hidden="true" fill="none" height="18" viewBox="0 0 18 18" width="18" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.4">
    <path d="m3.5 11 6-6 4.5 4.5-5 5H5z" /><path d="M8 14h6" />
  </svg>;
}

function CursorModeLabel({ mode }: { mode: CursorMode }) {
  switch (mode) {
    case "horizontal": return <span>{t("Horizontal cursor")}</span>;
    case "vertical": return <span>{t("Vertical cursor")}</span>;
    case "dot": return <span>{t("Dot")}</span>;
    case "arrow": return <span>{t("Arrow")}</span>;
    default: return <span>{t("Crosshair")}</span>;
  }
}

function GroupButton({ panelId, group, last, armed, favorites, onLast }: {
  panelId: string; group: OverlayGroup; last: OverlayType; armed: OverlayType | null; favorites: string[]; onLast(tool: OverlayType): void;
}) {
  const [open, setOpen] = useState(false);
  const tools = OVERLAY_TOOL_REGISTRY.filter(tool => tool.group === group);
  const shown = tools.some(tool => tool.id === armed) ? armed! : last;
  const arm = (tool: OverlayType | null) => setUi(panelId, { tool });
  const star = (id: OverlayType) => {
    const starred = favorites.includes(id);
    return <TxIconButton size="sm" icon="star" aria-pressed={starred} label={starred ? t("Remove from favorites") : t("Add to favorites")}
      tone={starred ? "active" : "default"} onClick={() => toggleFavorite(panelId, "drawingTools", id)} />;
  };
  return <div className="chart-dt-group">
    <TxTooltip label={OVERLAY_TOOL_REGISTRY.find(tool => tool.id === shown)!.label}>
      <TxButton variant="tool" size="sm" aria-pressed={armed === shown} aria-label={OVERLAY_TOOL_REGISTRY.find(tool => tool.id === shown)!.label}
        onClick={() => arm(armed === shown ? null : shown)}><DrawingToolGlyph type={shown} /></TxButton>
    </TxTooltip>
    <TxPopover open={open} onOpenChange={setOpen} label={GROUP_NAMES[group]} side="right"
      trigger={<TxButton variant="tool" size="sm" className="chart-dt-more" aria-label={t("{value} tools", { value: GROUP_NAMES[group] })}><TxIcon name="chevron" /></TxButton>}>
      <div className="chart-dt-menu" role="menu">
        <div className="chart-dt-menu-title">{GROUP_NAMES[group]}</div>
        {tools.map(tool => <div key={tool.id} className="chart-dt-row">
          <TxButton variant="row" size="sm" role="menuitemradio" aria-checked={armed === tool.id}
            onClick={() => { setOpen(false); onLast(tool.id as OverlayType); arm(tool.id as OverlayType); }}>
            <DrawingToolGlyph type={tool.id as OverlayType} /><span>{tool.label}</span>{TOOL_SHORTCUTS[tool.id as OverlayType] && <kbd>{TOOL_SHORTCUTS[tool.id as OverlayType]}</kbd>}
          </TxButton>
          {star(tool.id as OverlayType)}
        </div>)}
      </div>
    </TxPopover>
  </div>;
}

export function DrawingToolbar({ ctx, panelId }: { ctx: ModuleContext; panelId: string }) {
  const ui = useStore(state => state.ui[panelId]);
  const layout = useStore(state => state.layouts[panelId]);
  const favorites = layout?.favorites?.drawingTools ?? DEFAULT_FAVORITES.drawingTools;
  const active = layout.active;
  const multiChart = layout.charts.length > 1;
  const chart = useStore(state => state.charts[active]?.chart);
  const [last, setLast] = useState<Record<OverlayGroup, OverlayType>>(() => Object.fromEntries(OVERLAY_GROUPS.map(group =>
    [group, OVERLAY_TOOL_REGISTRY.find(tool => tool.group === group)!.id])) as Record<OverlayGroup, OverlayType>);
  const [cursorOpen, setCursorOpen] = useState(false);
  const drawings = chart ? chart.document.drawings[chart.drawingGroup] ?? [] : [];
  const cursorMode = cursorModeOf(chart?.document.display.cursorMode);
  const longPressTooltip = chart?.document.display.longPressTooltip === true;
  const isBrick = chart ? BRICK_TYPES.includes(chart.document.chartType) : false;
  const mainDrawings = isBrick ? [] : drawings.filter(drawing => drawing.paneId === PRICE_PANE);
  const unsyncedMainDrawings = mainDrawings.filter(drawing => drawing.sync !== "layout");
  const syncedMainDrawings = mainDrawings.filter(drawing => drawing.sync === "layout");
  const allLocked = drawings.length > 0 && drawings.every(drawing => drawing.locked);
  const removeAll = (what: "drawings" | "indicators" | "all") => void removeObjects(ctx, active, what);
  const setSyncDrawings = (enabled: boolean) => setLayout(panelId, current => ({ ...current, sync: { ...current.sync, drawings: enabled } }));
  const persistDisplay = (patch: Record<string, unknown>) => { if (active) void commit(ctx, active, [{ type: "display.update", patch }]); };
  const chooseCursor = (mode: CursorMode) => { setCursorOpen(false); const item = cursorModeMenuItem(mode); persistDisplay(item.display); setUi(panelId, item.ui); };
  const armHighlighter = () => { setCursorOpen(false); setUi(panelId, highlighterMenuItem().ui); };
  const enterEraser = () => { setCursorOpen(false); setUi(panelId, eraserMenuItem().ui); };
  const toggleLongPress = () => persistDisplay(longPressMenuItem(!longPressTooltip).display);
  const hasFavorites = favorites.some(isOverlayTool);
  const floatingShown = hasFavorites && !ui.favoriteTools.hidden;
  return <div className="chart-drawbar" role="toolbar" aria-label={t("Drawing tools")} aria-orientation="vertical">
    <div className="chart-dt-group">
      <TxTooltip label={t("Cross")}><TxButton variant="tool" size="sm" aria-pressed={ui.tool === null && ui.eraser !== true} aria-label={t("Cross")} onClick={() => setUi(panelId, crossMenuItem().ui)}>{ui.eraser ? <EraserGlyph /> : <CursorGlyph mode={cursorMode} />}</TxButton></TxTooltip>
      <TxPopover open={cursorOpen} onOpenChange={setCursorOpen} label={t("Cursor")} side="right"
        trigger={<TxButton variant="tool" size="sm" className="chart-dt-more chart-dt-cursor-more" aria-label={t("Cursor")}><TxIcon name="chevron" /></TxButton>}>
        <div className="chart-dt-menu chart-cursor-menu" role="menu">
          <div className="chart-dt-menu-title">{t("Cursor")}</div>
          {CURSOR_MODES.map(mode => <TxButton key={mode} variant="row" size="sm" role="menuitemradio" aria-checked={cursorMode === mode} onClick={() => chooseCursor(mode)}>
            <CursorGlyph mode={mode} /><CursorModeLabel mode={mode} />
          </TxButton>)}
          <span className="chart-dt-separator" role="separator" />
          <TxButton variant="row" size="sm" role="menuitemradio" aria-checked={ui.tool === "highlighter"} onClick={armHighlighter}>
            <DrawingToolGlyph type="highlighter" /><span>{t("Highlighter")}</span>
          </TxButton>
          <TxButton variant="row" size="sm" role="menuitemradio" aria-checked={ui.eraser === true} onClick={enterEraser}>
            <EraserGlyph /><span>{t("Erase")}</span>
          </TxButton>
          <span className="chart-dt-separator" role="separator" />
          <TxButton variant="row" size="sm" role="menuitemcheckbox" aria-checked={longPressTooltip} onClick={toggleLongPress}>
            <span className="chart-dt-menu-check">{longPressTooltip && <TxIcon name="check" />}</span><span>{t("Long press to show value tooltip")}</span>
          </TxButton>
        </div>
      </TxPopover>
    </div>
    <span className="chart-dt-divider" />
    {OVERLAY_GROUPS.map(group => <GroupButton key={group} panelId={panelId} group={group} last={last[group]} armed={ui.tool} favorites={favorites} onLast={tool => setLast({ ...last, [group]: tool })} />)}
    <span className="chart-dt-spacer" />
    <TxIconButton variant="tool" size="sm" icon="star" aria-pressed={floatingShown} disabled={!hasFavorites}
      label={floatingShown ? t("Hide favorite tools") : t("Show favorite tools")}
      onClick={() => setUi(panelId, { favoriteTools: { ...ui.favoriteTools, hidden: !ui.favoriteTools.hidden } })} />
    <TxMenu label={t("Magnet")} items={[
      { id: "off", label: t("Magnet off"), checked: ui.magnet === "off", onSelect: () => setUi(panelId, { magnet: "off" }) },
      { id: "weak", label: t("Weak magnet"), checked: ui.magnet === "weak", onSelect: () => setUi(panelId, { magnet: "weak" }) },
      { id: "strong", label: t("Strong magnet"), checked: ui.magnet === "strong", onSelect: () => setUi(panelId, { magnet: "strong" }) },
    ]} trigger={<TxIconButton variant="tool" size="sm" icon="magnet" label={t("Magnet")} tone={ui.magnet === "off" ? "default" : "active"} />} />
    <TxIconButton variant="tool" size="sm" icon="edit" label={t("Keep drawing")} tone={ui.keepDrawing ? "active" : "default"} onClick={() => setUi(panelId, { keepDrawing: !ui.keepDrawing })} />
    {multiChart && <TxMenu label={t("Sync drawings")} items={[
      { id: "layout", label: t("Sync in layout"), checked: layout.sync.drawings, onSelect: () => setSyncDrawings(true) },
      { id: "none", label: t("Do not sync"), checked: !layout.sync.drawings, onSelect: () => setSyncDrawings(false) },
      ...(unsyncedMainDrawings.length > 0 ? [{
        id: "sync-existing",
        label: unsyncedMainDrawings.length === 1
          ? t("Sync 1 existing drawing")
          : t("Sync {count} existing drawings", { count: unsyncedMainDrawings.length }),
        separated: true,
        onSelect: () => void commit(ctx, active, unsyncedMainDrawings.map(drawing => ({
          type: "drawing.update" as const, id: drawing.id, patch: { sync: "layout" as const },
        }))),
      }] : []),
      ...(syncedMainDrawings.length > 0 ? [{
        id: "unsync-existing",
        label: syncedMainDrawings.length === 1
          ? t("Stop syncing 1 drawing")
          : t("Stop syncing {count} drawings", { count: syncedMainDrawings.length }),
        separated: unsyncedMainDrawings.length === 0,
        onSelect: () => void commit(ctx, active, syncedMainDrawings.map(drawing => ({
          type: "drawing.update" as const, id: drawing.id, patch: { sync: null },
        }))),
      }] : []),
    ]} trigger={<TxIconButton variant="tool" size="sm" icon="link" label={t("Sync drawings")} tone={layout.sync.drawings ? "active" : "default"} />} />}
    {drawings.length > 0 && <TxIconButton variant="tool" size="sm" icon="lock" label={allLocked ? t("Unlock all drawings") : t("Lock all drawings")} tone={allLocked ? "active" : "default"}
      onClick={() => void commit(ctx, active, [{ type: "drawing.bulk", locked: !allLocked }])} />}
    <TxIconButton variant="tool" size="sm" icon={ui.drawingsHidden ? "eye-off" : "eye"} label={ui.drawingsHidden ? t("Show all drawings") : t("Hide all drawings")} tone={ui.drawingsHidden ? "active" : "default"}
      onClick={() => setUi(panelId, { drawingsHidden: !ui.drawingsHidden })} />
    {(drawings.length > 0 || (chart?.document.indicators.length ?? 0) > 0) && <TxMenu label={t("Remove")} items={[
      ...(drawings.length ? [{ id: "drawings", label: drawings.length === 1 ? t("Remove 1 drawing") : t("Remove {count} drawings", { count: drawings.length }), onSelect: () => removeAll("drawings") }] : []),
      ...(chart?.document.indicators.length ? [{ id: "indicators", label: chart.document.indicators.length === 1 ? t("Remove 1 indicator") : t("Remove {count} indicators", { count: chart.document.indicators.length }), onSelect: () => removeAll("indicators") }] : []),
      ...(drawings.length && chart?.document.indicators.length ? [{ id: "all", label: t("Remove drawings and indicators"), tone: "danger" as const, onSelect: () => removeAll("all") }] : []),
    ]} trigger={<TxIconButton variant="tool" size="sm" icon="trash" label={t("Remove objects")} />} />}
  </div>;
}
