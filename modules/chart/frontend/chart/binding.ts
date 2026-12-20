/* One chart on screen: its feed and document drive a ChartView, its indicator views and its drawing layers.
   React mounts it; everything that changes every frame stays out of React. */
import { watchTheme, type ModuleContext } from "@talyx/sdk";
import { t } from "../i18n";
import { ChartView, DEFAULT_WHEEL_ZOOM, cursorModeOf } from "../engine/ChartView";
import { linesFromAlerts, withPrice } from "../engine/alertLines";
import { BRICK_CHART_TYPES } from "../engine/mainSeries";
import type { PaneRect } from "../engine/paneLayout";
import { chartColorsWith, watchUpColor } from "../engine/theme";
import { shownFormat } from "../engine/precision";
import { barTimeText } from "../engine/timeZone";
import { upperBound, type FutureBars } from "../engine/timeMap";
import { DrawingController } from "../drawings/controller";
import { drawingDefaults } from "../drawings/defaults";
import { positionUnits } from "../drawings/positionMetrics";
import type { AnchoredVwapPrefix } from "../drawings/statisticalOverlays";
import type { Drawing } from "../drawings/types";
import { post } from "../api";
import { chartAction, chartEntry, commit, message, selectDrawing, selectDrawings, setAtStart, setAutoScale, setExchangeZone, setHover, setPricePointer, setViewReady, store, upsertAlert, type PanelUi } from "../store";
import { BRICK_TYPES, type ChartDocument, type ChartState } from "../wire";
import { isDailyOrLonger } from "./timeframes";
import { keptCenterTime, keepsCenterOnTimeframe, visibleCenterTime } from "./timeframeCenter";
import type { FeedEvent } from "../feed";
import { OrderFlowController } from "./orderFlowController";
import {
  ChartViewSync,
  FUTURE_LOW_WATER,
  backfillChartHistory,
  fetchOlderHistory,
  focusMatchesChart,
  forwardChartHistory,
  historyStartVisible,
  isNonNegativeAsset,
  loadCalendarFuture,
  maxDrawingFutureTime,
  showChartFocus,
  type CalendarLoadOptions,
  type HistoryRange,
} from "./bindingHistory";
import { BindingEventsManager, BindingResearchManager, type EventMarkCallbacks } from "./bindingOverlays";
import { BindingSeriesManager, createPendingFeedBatch, flushFeedBatch, recordFeedEvent, type FeedFlushHost } from "./bindingStream";
import { LongPressTracker, valueTooltipContent, type ValueTooltipTip } from "./longPress";

export { focusMatchesChart, isNonNegativeAsset };
export type { EventMarkCallbacks };

export interface VisibleTimeRange {
  fromTime: number;
  toTime: number;
  centerTime: number;
}

export interface CrosshairSync {
  time: number;
  price: number | null;
  priceKey: string;
}

export interface PaneLabelHoverHit {
  key: string;
  paneId: string;
  x: number;
  top: number;
  bottom: number;
  text: string;
  tooltip: string;
}

/** Identity key for comparable price scales across synced charts (same instrument, price basis, adjustment, import). */
export function crosshairPriceKey(document: Pick<ChartDocument, "instrument" | "series">): string {
  const { series } = document;
  return [
    document.instrument.instrumentId,
    series.priceBasis ?? "last",
    series.adjustment ?? "raw",
    series.adjustmentAnchor ?? "",
    series.importId ?? "",
  ].join("|");
}

export interface BindingEvents {
  openDrawing(id: string, tab?: "text"): void;
  drawingMenu(id: string, x: number, y: number): void;
  /** Right click on the chart away from a drawing: the price under it in the price pane, or null in another pane. */
  chartMenu(x: number, y: number, price: number | null): void;
  /** Right click on the main price scale. */
  scaleMenu(x: number, y: number): void;
  toolDone(): void;
  /** The crosshair moved on this chart (time + comparable price info, or null when it left). */
  crosshair(sync: CrosshairSync | null): void;
  /** The visible time window moved on this chart (for multi-chart Date range sync). */
  visibleRange?(range: VisibleTimeRange): void;
  /** The user clicked a time point on the plot or bottom time scale (for multi-chart Time sync). */
  timeClick?(time: number): void;
  /** Whether newly drawn price-pane drawings should carry `sync: "layout"`. */
  syncDrawings?(): boolean;
}

/** Max pointer travel (px) between pointerdown and click before treating the gesture as a pan/drag instead of a click. */
export const CLICK_DRAG_THRESHOLD = 4;
/** Window (ms) after the last post-drag kinetic-scroll frame during which a click arrests the glide instead of syncing time. */
export const KINETIC_COAST_WINDOW_MS = 80;

const BLOCKED_CLICK_TARGET = "button, a, input, textarea, select, [role=dialog], [role=menu], [role=toolbar]";
const AVWAP_CACHE_MAX = 128;
const AVWAP_ERROR_COOLDOWN_MS = 15_000;

export class ChartBinding {
  view: ChartView | null = null;
  private controller: DrawingController | null = null;
  private readonly series: BindingSeriesManager;
  private readonly research: BindingResearchManager;
  private readonly eventMarks: BindingEventsManager;
  private readonly viewSync: ChartViewSync;
  private document: ChartDocument | null = null;
  private exchangeZone = "UTC";
  private future: FutureBars | null = null;
  private futureFor = "";
  private calendarAnchoredAt: number | null = null;
  private calendarLoading = false;
  private calendarLoadPending = false;
  private calendarExhaustedKey: string | null = null;
  private calendarEpoch = 0;
  private backfilling = false;
  private backfillToken = 0;
  private readonly avwapPrefixes = new Map<string, AnchoredVwapPrefix>();
  private readonly avwapInflight = new Set<string>();
  private readonly avwapFailedUntil = new Map<string, number>();
  private avwapSeriesId = "";
  private clickGesture: { x: number; y: number; pointerId?: number; moved: boolean; blocked: boolean } | null = null;
  private pointerPressed = false;
  private dragCoasting = false;
  private lastCoastRangeAt = 0;
  /** The series and chart-type projection mode the engine's bars belong to. */
  private barsSeries = "";
  private barsTimeframe = "";
  private barsInstrument = "";
  private barsBrick = false;
  private partialSeriesId = "";
  /** Visible center time captured when switching timeframes with `keepCenterOnTimeframe` enabled. */
  private keepCenterAt: number | null = null;
  private wheelZoom: number;
  private readonly alertLayoutListeners = new Set<() => void>();
  private stopViewAlertLayout: (() => void) | null = null;
  private disposed = false;
  private readonly stops: (() => void)[] = [];
  private orderFlow: OrderFlowController | null = null;
  private activePane = true;
  private awayFromLatest = false;
  private pointerInside = false;
  private pointerCrosshairActive = false;
  private syncedCrosshair = false;
  private badgeCursorOwned = false;
  /** Stream items only mark what changed; the engine is touched once per frame, never inside the stream's callback. */
  private pending = createPendingFeedBatch();
  private flushQueued = 0;
  private pendingDocument: ChartState | null = null;
  /** Long-press value tooltip timer/state: shown only when display.longPressTooltip is on and no tool/eraser/marquee owns the pointer. */
  private readonly longPress: LongPressTracker;

  private readonly flushHost: FeedFlushHost;
  private readonly clock = setInterval(() => this.tick(), 1000);

  /** The countdown follows the forming bar while the market is open (hidden when closed or replaying). */
  private tick(): void {
    const entry = chartEntry(this.chartId), bars = entry?.feed.bars;
    if (!this.view || !bars) return;
    if (entry.replay?.active) {
      this.view.setCountdown(null);
      return;
    }
    const open = (entry.status?.state === "live" || entry.status?.state === "delayed") && this.document?.display.scales?.countdown !== false;
    const close = bars.closeTime[bars.closeTime.length - 1];
    this.view.setCountdown(open && close !== undefined && close > Date.now() ? close : null);
  }

  constructor(
    private readonly element: HTMLElement,
    private readonly ctx: ModuleContext,
    readonly chartId: string,
    private ui: PanelUi,
    private readonly events: BindingEvents,
    private readonly panePositions: (rects: Map<string, PaneRect>) => void,
    private readonly eventCallbacks?: EventMarkCallbacks,
    active = true,
    private readonly onAwayFromLatest?: (away: boolean) => void,
    private readonly onNotice?: (title: string, detail: string) => void,
    initialWheelZoom = DEFAULT_WHEEL_ZOOM,
    private readonly onLabelHover?: (hit: PaneLabelHoverHit | null) => void,
    private readonly onValueTooltip?: (tip: ValueTooltipTip | null) => void,
  ) {
    this.activePane = active;
    this.wheelZoom = initialWheelZoom;
    this.series = new BindingSeriesManager(chartId);
    this.research = new BindingResearchManager(ctx, chartId, () => this.disposed, () => this.document);
    this.eventMarks = new BindingEventsManager(ctx, chartId, eventCallbacks, () => this.disposed, () => this.document, () => this.future);
    this.viewSync = new ChartViewSync(ctx, chartId, () => this.disposed);
    this.flushHost = this.createFlushHost();
    this.longPress = new LongPressTracker({
      enabled: () => this.longPressEnabled(),
      show: (clientX, clientY) => this.showValueTooltip(clientX, clientY),
      hide: () => this.onValueTooltip?.(null),
    });
    const entry = chartEntry(chartId);
    this.stops.push(entry.feed.listen(this.feedEvent));
    this.attachDomAndStoreSubscriptions(element, chartId);
    if (entry.chart) this.documentChanged(entry.chart);
  }

  private attachDomAndStoreSubscriptions(element: HTMLElement, chartId: string): void {
    element.addEventListener("contextmenu", this.contextMenu);
    element.addEventListener("pointerdown", this.handlePointerDown, true);
    element.addEventListener("pointermove", this.handlePointerMove, true);
    element.addEventListener("pointercancel", this.handlePointerCancel, true);
    element.addEventListener("click", this.handleCanvasClick, true);
    if (typeof window !== "undefined") {
      window.addEventListener("pointerup", this.handleWindowPointerUp, true);
      window.addEventListener("pointercancel", this.handlePointerCancel, true);
      window.addEventListener("keydown", this.handleWindowKeyDown, true);
    }
    // A crosshair shown by layout sync is not the pointer: the "+" by the price scale follows only the pointer.
    const enter = () => { this.pointerInside = true; };
    const leave = (event: PointerEvent) => {
      this.pointerInside = false;
      this.longPress?.cancel();
      this.onLabelHover?.(null);
      if (!(event.relatedTarget instanceof Element && event.relatedTarget.closest(".chart-price-plus"))) setPricePointer(chartId, null);
    };
    // The "+" mounts underneath a stationary pointer, so WebKit re-hit-tests the pointer and can deliver the canvas
    // mouseleave (and with it Lightweight Charts' crosshair clear) BEFORE the leave handler above. That handler then
    // still sees pointerInside set, clears the pointer and unmounts the button; the pointer is over the canvas again,
    // WebKit re-hit-tests once more, and the button blinks at a fixed rate. Keep the flag correct in the capture phase,
    // which always runs before Lightweight Charts' own bubble handlers, so moving onto the "+" is never a "left the
    // chart" to the crosshair handler. Leaving the button is what clears the pointer (PricePlus' own leave handler).
    const out = (event: PointerEvent) => {
      if (!(event.relatedTarget instanceof Node) || !element.contains(event.relatedTarget)) this.pointerInside = false;
    };
    const over = () => { this.pointerInside = true; };
    // Dragging the price scale turns Auto off and a double click on it turns it on again; the engine says neither.
    const scaled = () => { if (this.view) setAutoScale(chartId, this.view.autoScale()); };
    element.addEventListener("pointerenter", enter); element.addEventListener("pointerleave", leave);
    element.addEventListener("pointerout", out, true); element.addEventListener("pointerover", over, true);
    element.addEventListener("pointerup", scaled); element.addEventListener("dblclick", scaled);
    this.stops.push(() => {
      element.removeEventListener("contextmenu", this.contextMenu);
      element.removeEventListener("pointerdown", this.handlePointerDown, true);
      element.removeEventListener("pointermove", this.handlePointerMove, true);
      element.removeEventListener("pointercancel", this.handlePointerCancel, true);
      element.removeEventListener("click", this.handleCanvasClick, true);
      if (typeof window !== "undefined") {
        window.removeEventListener("pointerup", this.handleWindowPointerUp, true);
        window.removeEventListener("pointercancel", this.handlePointerCancel, true);
        window.removeEventListener("keydown", this.handleWindowKeyDown, true);
      }
      element.removeEventListener("pointerenter", enter); element.removeEventListener("pointerleave", leave);
      element.removeEventListener("pointerout", out, true); element.removeEventListener("pointerover", over, true);
      element.removeEventListener("pointerup", scaled); element.removeEventListener("dblclick", scaled);
    });
    this.stops.push(store.subscribe((state, previous) => {
      if (state.charts === previous.charts && state.alerts === previous.alerts) return;
      const now = state.charts[chartId]?.chart, before = previous.charts[chartId]?.chart;
      if (now && now !== before) { this.pendingDocument = now; this.queueFlush(); }
      if (state.charts[chartId]?.focus && state.charts[chartId]?.focus !== previous.charts[chartId]?.focus) {
        this.keepCenterAt = null;
        this.showFocus();
      }
      if (state.alerts !== previous.alerts) this.showAlerts();
      const replayNow = state.charts[chartId]?.replay, replayBefore = previous.charts[chartId]?.replay;
      const replayToggled = replayNow?.active !== replayBefore?.active;
      const replayMoved = replayNow?.at !== replayBefore?.at;
      if (replayToggled) {
        // A replay's window is bounded by the replay point, not by the start of history: hide while the feed swaps,
        // then let the next window's range event re-derive it (it may still be the replay's window for a frame).
        this.view?.setHistoryStart(false);
        this.tick();
        this.showAlerts();
        this.view?.setAlertEditing(this.ui.tool === null && this.ui.eraser !== true && !replayNow?.active);
        this.showDrawings();
        if (this.document) {
          this.eventMarks.sync(this.document, true, this.future);
          if (this.view) this.research.sync(this.view, this.document, true);
          if (this.document.instrument.calendarId !== "24_7") {
            void chartAction(this.chartId, () => this.loadCalendar(this.document!, replayNow?.active ? replayNow.at ?? undefined : undefined));
          }
        }
      } else if (replayMoved && replayNow?.active) {
        this.showDrawings();
        if (this.document) {
          this.eventMarks.sync(this.document, true, this.future);
          if (this.view) this.research.sync(this.view, this.document, false);
        }
      }
    }));
    // The user's up/down and global theme live on the root element; the canvas holds concrete colours, so it is restyled.
    const restyleOnRoot = () => {
      if (!this.view || !this.document) return;
      this.view.restyle(chartColorsWith(this.document.display.appearance));
      this.orderFlow?.restyle(this.document);
      this.eventMarks.restyle(this.document);
      this.series.rebuildAllIndicators();
      this.syncIndicators(false);
      this.research.sync(this.view, this.document, true);
    };
    this.stops.push(watchUpColor(restyleOnRoot));
    this.stops.push(watchTheme(restyleOnRoot));
  }

  dispose(): void {
    this.disposed = true;
    this.avwapPrefixes.clear();
    this.avwapInflight.clear();
    this.viewSync.dispose();
    cancelAnimationFrame(this.flushQueued);
    clearInterval(this.clock);
    for (const stop of this.stops) stop();
    this.teardown();
  }

  setUi(ui: PanelUi): void {
    const toolChanged = ui.tool !== this.ui.tool;
    const eraserChanged = (ui.eraser === true) !== (this.ui.eraser === true);
    const hiddenChanged = ui.drawingsHidden !== this.ui.drawingsHidden;
    this.ui = ui;
    if (toolChanged) this.controller?.arm(ui.tool);
    this.controller?.setOptions(this.drawingOptions());
    if (toolChanged || eraserChanged) this.longPress?.cancel();
    // The pointer dot belongs to the idle cursor: hidden while a drawing tool, the eraser or a marquee owns the pointer.
    this.view?.setPointerDotSuppressed?.(ui.tool !== null || ui.eraser === true);
    this.view?.setAlertEditing(ui.tool === null && ui.eraser !== true && !chartEntry(this.chartId)?.replay?.active);
    if (ui.tool !== null || ui.eraser === true) {
      this.badgeCursorOwned = false;
      this.onLabelHover?.(null);
      this.eventCallbacks?.onHover(null);
    }
    if (this.document) this.orderFlow?.sync(this.document, ui.dom && this.activePane);
    if (hiddenChanged) this.showDrawings();
  }

  /** Chart settings › Wheel zoom sensitivity (0.1 to 3.0; default 1.0). */
  setWheelZoom(value: number): void {
    this.wheelZoom = value;
    this.view?.setWheelZoom(value);
  }

  /** Subscribe to view paint/layout updates for alert line action buttons (zero idle rAF). */
  onAlertLayout(listener: () => void): () => void {
    this.alertLayoutListeners.add(listener);
    if (this.alertLayoutListeners.size === 1 && this.view && !this.stopViewAlertLayout) {
      this.stopViewAlertLayout = this.view.onAlertLayout(this.notifyAlertLayout);
    }
    return () => {
      this.alertLayoutListeners.delete(listener);
      if (this.alertLayoutListeners.size === 0) {
        this.stopViewAlertLayout?.();
        this.stopViewAlertLayout = null;
      }
    };
  }

  private readonly notifyAlertLayout = () => {
    for (const listener of this.alertLayoutListeners) listener();
  };

  setActive(active: boolean): void {
    if (this.activePane === active) return;
    this.activePane = active;
    if (this.document) this.orderFlow?.sync(this.document, this.ui.dom && this.activePane);
  }

  setSelectedEventKey(key: string | null): void { this.eventMarks.setSelectedKey(key); }

  private isBlockedTarget(target: EventTarget | null): boolean {
    if (!target || typeof (target as { closest?: unknown }).closest !== "function") return false;
    return Boolean((target as Element).closest(BLOCKED_CLICK_TARGET));
  }

  private isTimeClickBlocked(event: MouseEvent): boolean {
    if (!this.view) return true;
    if (this.ui.tool !== null || this.ui.eraser === true || this.ui.replayPick !== null) return true;
    if (this.controller?.isInteracting()) return true;
    if (this.isBlockedTarget(event.target)) return true;
    if (this.view.onPriceScale(event.clientX)) return true;
    const hitPane = this.view.paneAt(event.clientX, event.clientY);
    if (hitPane) {
      if (this.controller?.selected) return true;
      if (this.view.layer(hitPane.pane)?.hit(hitPane.x, hitPane.y)) return true;
      if (hitPane.paneId === "price") {
        if (this.eventMarks.badgeAt(hitPane.x, hitPane.y)) return true;
        if (this.view.hasAlertLineAt(event.clientX, event.clientY)) return true;
      }
      return false;
    }
    return this.view.timeAtClient(event.clientX, event.clientY) === null;
  }

  private onPointerDown(event: PointerEvent): void {
    if (event.button !== 0 || event.isPrimary === false) {
      this.clickGesture = null;
      return;
    }
    const arrestingKinetic = this.dragCoasting && this.lastCoastRangeAt > 0
      && (Date.now() - this.lastCoastRangeAt) <= KINETIC_COAST_WINDOW_MS;
    this.pointerPressed = true;
    this.onLabelHover?.(null);
    this.dragCoasting = false;
    this.lastCoastRangeAt = 0;
    this.clickGesture = {
      x: event.clientX,
      y: event.clientY,
      pointerId: event.pointerId,
      moved: false,
      blocked: arrestingKinetic || this.isTimeClickBlocked(event),
    };
    this.longPress?.press(event.clientX, event.clientY, event.pointerId);
  }

  private onPointerMove(event: PointerEvent): void {
    this.longPress?.move(event.clientX, event.clientY, event.pointerId);
    const gesture = this.clickGesture;
    if (!gesture || gesture.moved) return;
    if (event.pointerId !== undefined && gesture.pointerId !== undefined && event.pointerId !== gesture.pointerId) return;
    if (Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) > CLICK_DRAG_THRESHOLD) {
      gesture.moved = true;
    }
  }

  private onWindowPointerUp(event: PointerEvent): void {
    this.longPress?.release(event.pointerId);
    const gesture = this.clickGesture;
    if (gesture && event.pointerId !== undefined && gesture.pointerId !== undefined && event.pointerId !== gesture.pointerId) return;
    this.pointerPressed = false;
    if (gesture && !gesture.blocked && gesture.moved) {
      this.dragCoasting = true;
      this.lastCoastRangeAt = 0;
    }
  }

  private onCanvasClick(event: MouseEvent): void {
    const gesture = this.clickGesture;
    this.clickGesture = null;
    if (!this.view) return;
    let hitBadge = false;
    if (this.eventCallbacks) {
      const hitPane = this.view.paneAt(event.clientX, event.clientY);
      if (!hitPane || hitPane.paneId !== "price") {
        this.eventCallbacks.onClick(null);
      } else {
        const badge = this.eventMarks.badgeAt(hitPane.x, hitPane.y);
        if (badge) {
          hitBadge = true;
          event.stopPropagation();
          event.preventDefault();
          this.eventCallbacks.onClick(badge);
        } else {
          this.eventCallbacks.onClick(null);
        }
      }
    }
    if (hitBadge || !this.events.timeClick) return;
    if (event.button !== 0 || event.detail > 1) return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!gesture || gesture.blocked || gesture.moved) return;
    if (Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) > CLICK_DRAG_THRESHOLD) return;
    if (this.isTimeClickBlocked(event)) return;
    const time = this.view.timeAtClient(event.clientX, event.clientY);
    if (time === null || !Number.isFinite(time)) return;
    this.events.timeClick(Math.round(time));
  }

  private readonly handlePointerDown = (event: PointerEvent) => this.onPointerDown(event);
  private readonly handlePointerMove = (event: PointerEvent) => this.onPointerMove(event);
  private readonly handleWindowPointerUp = (event: PointerEvent) => this.onWindowPointerUp(event);
  private readonly handlePointerCancel = () => {
    this.pointerPressed = false; this.dragCoasting = false; this.lastCoastRangeAt = 0; this.clickGesture = null;
    this.longPress?.cancel();
  };
  private readonly handleWindowKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") this.longPress?.cancel();
  };
  private readonly handleCanvasClick = (event: MouseEvent) => this.onCanvasClick(event);

  /** A drawing's own menu is the drawing controller's (it stops the event first). */
  private readonly contextMenu = (event: MouseEvent) => {
    event.preventDefault();
    if (this.view?.onPriceScale(event.clientX)) { this.events.scaleMenu(event.clientX, event.clientY); return; }
    const hit = this.view?.paneAt(event.clientX, event.clientY) ?? null;
    this.events.chartMenu(event.clientX, event.clientY, hit?.paneId === "price" ? this.view!.priceAt(hit.y) : null);
  };

  // ── building ──────────────────────────────────────────────────────────

  private updateAwayFromLatest(): void {
    const away = Boolean(this.view?.isAwayFromLatest());
    if (away !== this.awayFromLatest) {
      this.awayFromLatest = away;
      this.onAwayFromLatest?.(away);
    }
  }

  private teardown(): void {
    this.pointerPressed = false;
    this.dragCoasting = false;
    this.lastCoastRangeAt = 0;
    this.clickGesture = null;
    this.longPress?.cancel();
    this.onValueTooltip?.(null);
    this.syncedCrosshair = false;
    this.badgeCursorOwned = false;
    this.onLabelHover?.(null);
    if (this.pointerCrosshairActive) {
      this.pointerCrosshairActive = false;
      this.events.crosshair(null);
    }
    if (this.awayFromLatest) {
      this.awayFromLatest = false;
      this.onAwayFromLatest?.(false);
    }
    this.research.clearRendered();
    this.avwapPrefixes?.clear();
    this.avwapInflight?.clear();
    this.avwapFailedUntil?.clear();
    this.avwapSeriesId = "";
    this.orderFlow?.dispose(); this.orderFlow = null;
    this.eventMarks.detach(this.view);
    this.series.disposeAll();
    this.stopViewAlertLayout?.();
    this.stopViewAlertLayout = null;
    this.controller?.dispose(); this.controller = null;
    this.view?.dispose(); this.view = null;
    setViewReady(this.chartId, false);
  }

  private zone(document: ChartDocument): { zone: string; dateOnly: boolean } {
    const dateOnly = isDailyOrLonger(document.series.timeframe!);
    const chosen = document.display.timeZone ?? "exchange";
    return { zone: dateOnly || chosen === "exchange" ? this.exchangeZone : chosen, dateOnly };
  }

  /** Whether the view's horizontal scale reads time in another zone or date mode than this document needs now (display
      zone, the exchange's zone once its calendar answers, daily or intraday). Every input reaches the scale through here. */
  private scaleStale(): boolean {
    return this.view !== null && this.document !== null && JSON.stringify(this.view.scale.config) !== JSON.stringify(this.zone(this.document));
  }

  /** The engine is built once bars and the exchange's zone are known, and again when the zone or date mode changes.
      `centerOverride` places the view at a time whatever the window's own place is: the deferred window of a
      timeframe switch whose backfill found nothing older settles on the earliest bar it has that way. */
  private build(resetAfterBuild = false, centerOverride?: number | null): void {
    const document = this.document!, feed = chartEntry(this.chartId).feed;
    const hasBars = feed.bars.time.length > 0;
    const readyWindow = hasBars && !feed.partial;
    const brickNow = BRICK_CHART_TYPES.has(document.chartType);
    const brickChanged = readyWindow && this.barsSeries !== "" && this.barsBrick !== brickNow;
    const seriesChanged = readyWindow && this.barsSeries !== "" && this.barsSeries !== document.series.seriesId;
    const keepCenter = readyWindow && !brickChanged && keepsCenterOnTimeframe(document, {
      instrumentId: this.barsInstrument,
      timeframe: this.barsTimeframe,
    });
    const pendingCenter = readyWindow && !seriesChanged && !brickChanged ? this.keepCenterAt : null;
    // A rebuild of the same series (a zone or date-mode change: the calendar's zone arriving, the display zone) keeps
    // the place the view shows; opening at the newest bar is only for the first window and for another series.
    const preserved = readyWindow && !seriesChanged && !brickChanged && this.view
      ? (this.keepCenterAt ?? visibleCenterTime(this.view))
      : null;
    const center = centerOverride !== undefined
      ? centerOverride
      : keepCenter ? (this.keepCenterAt ?? visibleCenterTime(this.view)) : pendingCenter ?? preserved;
    const awaitingBackfill = centerOverride === undefined && center !== null && readyWindow
      && center < feed.bars.time[0] && feed.hasMoreBefore && !feed.limitReached;
    this.teardown();
    if (readyWindow) {
      this.barsSeries = document.series.seriesId;
      this.barsTimeframe = document.series.timeframe ?? "";
      this.barsInstrument = document.series.instrumentId;
      this.barsBrick = brickNow;
      this.keepCenterAt = awaitingBackfill ? center : null;
      this.backfilling = false;
    } else if (!this.barsSeries && !hasBars) {
      this.barsSeries = document.series.seriesId;
      this.barsBrick = brickNow;
    }
    const view = new ChartView(this.element, {
      zone: this.zone(document), type: document.chartType, format: this.format(), colors: chartColorsWith(document.display.appearance),
      // Keep LWC crosshair in Normal mode so DrawingController + DrawingLayer enforce exact configured magnet ranges.
      magnet: false, box: feed.boxSize, future: this.future ?? undefined, panePositions: this.panePositions,
      nonNegativePrice: isNonNegativeAsset(document.instrument.assetClass),
      onAlertMoved: (alertId, price) => this.moveAlert(alertId, price),
      alertEditing: this.ui.tool === null && this.ui.eraser !== true && !chartEntry(this.chartId)?.replay?.active,
    }, feed.bars);
    view.setWheelZoom(this.wheelZoom);
    this.view = view;
    if (this.alertLayoutListeners.size > 0) {
      this.stopViewAlertLayout = view.onAlertLayout(this.notifyAlertLayout);
    }
    setViewReady(this.chartId, true);
    view.pointValue = positionUnits(document.instrument).pointValue;
    view.avwapPrefixResolver = drawing => this.resolveAvwapPrefix(drawing);
    this.applyScale(document);
    this.applyDisplay(document);
    this.wireViewEvents(view);
    this.orderFlow = new OrderFlowController(this.ctx, this.chartId, view, document, this.ui.dom && this.activePane);
    this.eventMarks.attach(view, document, this.future);
    this.controller = new DrawingController(view, {
      commit: commands => commit(this.ctx, this.chartId, commands).then(done => { this.showDrawings(); return done; }),
      select: id => selectDrawing(this.chartId, id),
      selectMany: (ids, primary) => selectDrawings(this.chartId, ids, primary),
      toolDone: () => this.events.toolDone(),
      open: (id, tab) => this.events.openDrawing(id, tab),
      menu: (id, x, y) => this.events.drawingMenu(id, x, y),
    }, this.drawingOptions());
    this.controller.arm(this.ui.tool);
    this.showAlerts();
    this.syncIndicators(true);
    const latest = feed.bars.time[feed.bars.time.length - 1];
    const centered = center !== null && readyWindow && !awaitingBackfill
      && (view.centerOn(Math.max(center, feed.bars.time[0]), false)
        || (latest !== undefined && center > latest && view.centerOn(latest, false)));
    if (centered) {
      setAutoScale(this.chartId, true);
    } else if ((resetAfterBuild || seriesChanged || brickChanged) && !awaitingBackfill) {
      view.resetView(false);
      setAutoScale(this.chartId, true);
    }
    if (awaitingBackfill && center !== null) this.fetchOlder({ to: center });
    this.showFocus();
    this.tick();
    setAutoScale(this.chartId, true);
    this.viewSync.resend(view);
    this.updateAwayFromLatest();
    this.notifyAlertLayout();
  }

  /** Sync this chart to a clicked timestamp from another chart in the layout:
      center immediately when inside the loaded window, backfill older bars first when earlier history is available,
      or clamp safely to the earliest loaded bar when history is exhausted or capped. */
  syncTimeTo(time: number): void {
    if (this.disposed || !Number.isFinite(time)) return;
    const entry = chartEntry(this.chartId);
    if (!entry) return;
    const feed = entry.feed;
    if (!this.view || feed.partial) {
      if (!feed.loaded || feed.partial || feed.bars.time.length > 0) this.keepCenterAt = time;
      return;
    }
    if (feed.bars.time.length === 0) return;
    const earliest = feed.bars.time[0];
    const latest = feed.bars.time[feed.bars.time.length - 1];
    if (time < earliest) {
      if (feed.hasMoreBefore && !feed.limitReached) {
        this.keepCenterAt = time;
        this.fetchOlder({ to: time });
        return;
      }
      this.keepCenterAt = null;
      this.view.syncCenterOn(earliest);
      return;
    }
    if (time > latest && feed.hasMoreAfter) {
      this.keepCenterAt = time;
      this.fetchOlder({ after: time });
      return;
    }
    this.keepCenterAt = null;
    if (!this.view.syncCenterOn(time) && time > latest) {
      this.view.syncCenterOn(latest);
    }
  }

  /** Jump this chart to the latest bar and cancel any pending historical center target. */
  anchorToLatest(): void {
    this.keepCenterAt = null;
    this.view?.anchorToLatest();
  }

  /** Pre-window cumulative VWAP state for an Anchored VWAP whose anchor lies before the loaded window. */
  private resolveAvwapPrefix(drawing: Drawing): AnchoredVwapPrefix | null {
    const entry = chartEntry(this.chartId);
    const feed = entry?.feed;
    const doc = this.document;
    if (!feed || !doc || !feed.bars.time.length || !drawing.points.length) return null;
    const seriesId = doc.series.seriesId;
    if (this.avwapSeriesId !== seriesId) {
      this.avwapSeriesId = seriesId;
      this.avwapPrefixes.clear();
      this.avwapFailedUntil.clear();
    }
    const windowStart = feed.bars.time[0];
    const anchorTime = drawing.points[0].time;
    if (anchorTime >= windowStart) return null;
    const key = `${seriesId}|${doc.chartType}|${anchorTime}|${windowStart}`;
    const cached = this.avwapPrefixes.get(key);
    if (cached !== undefined) return cached;
    const failedUntil = this.avwapFailedUntil.get(key);
    if (failedUntil !== undefined && Date.now() < failedUntil) return null;
    if (!this.avwapInflight.has(key)) {
      this.avwapInflight.add(key);
      void post(this.ctx, "/charts/avwap-prefix", {
        chartId: this.chartId,
        anchorTime,
        windowStart,
      }, { timeoutMs: 60_000 }).then(result => {
        this.avwapInflight.delete(key);
        if (this.disposed || this.document?.series.seriesId !== seriesId) return;
        this.avwapFailedUntil.delete(key);
        if (this.avwapPrefixes.size >= AVWAP_CACHE_MAX) {
          const oldest = this.avwapPrefixes.keys().next().value;
          if (oldest !== undefined) this.avwapPrefixes.delete(oldest);
        }
        this.avwapPrefixes.set(key, {
          cumPV: result.cumPV,
          cumV: result.cumV,
          missingVolumeCount: result.missingVolumeCount,
          hasGap: result.hasGap,
        });
        this.view?.redrawDrawingLayers();
      }, () => {
        this.avwapInflight.delete(key);
        if (!this.disposed) this.avwapFailedUntil.set(key, Date.now() + AVWAP_ERROR_COOLDOWN_MS);
      });
    }
    return null;
  }

  /** Project another synced chart's crosshair onto this chart: same price scale projects exact price, others vertical line only. */
  syncCrosshair(sync: CrosshairSync | null): void {
    if (!this.view) return;
    if (!sync) {
      if (!this.syncedCrosshair) return;
      this.syncedCrosshair = false;
      this.view.showCrosshairAt(null);
      return;
    }
    this.syncedCrosshair = true;
    const matchedPrice = this.document && crosshairPriceKey(this.document) === sync.priceKey ? sync.price : null;
    this.view.showCrosshairAt(sync.time, { price: matchedPrice, hideHorzWithoutPrice: true });
  }

  private wireViewEvents(view: ChartView): void {
    view.onReadout(index => setHover(this.chartId, index));
    view.onCrosshair(at => {
      const price = at && at.paneIndex === view.pricePane ? view.priceAt(at.y) : null;
      if (this.pointerInside) {
        setPricePointer(this.chartId, at && price !== null ? { y: at.y, price } : null);
      }
      const drawingBusy = this.ui.tool !== null || this.ui.eraser === true || Boolean(this.controller?.isInteracting());
      let badgeHit = false;
      if (this.eventCallbacks) {
        const badge = !drawingBusy && at && this.pointerInside && at.paneIndex === view.pricePane
          ? this.eventMarks.badgeAt(at.x, at.y)
          : null;
        badgeHit = Boolean(badge);
        if (!view.alertLineOwnsCursor() && !drawingBusy) {
          this.element.style.cursor = badge ? "pointer" : "";
          this.badgeCursorOwned = Boolean(badge);
        } else if (this.badgeCursorOwned) {
          this.badgeCursorOwned = false;
          if (!view.alertLineOwnsCursor() && this.ui.tool === null && this.ui.eraser !== true && this.element.style.cursor === "pointer") {
            this.element.style.cursor = "";
          }
        }
        this.eventCallbacks.onHover(badge);
      }
      if (this.onLabelHover) {
        if (
          !badgeHit
          && at
          && this.pointerInside
          && !this.pointerPressed
          && !drawingBusy
        ) {
          const paneId = view.paneIdAt(at.paneIndex);
          const matched = paneId ? this.series.hitLabel(at.paneIndex, at.x, at.y) : null;
          if (paneId && matched) {
            const leftScaleWidth = view.chart.priceScale("left").width();
            this.onLabelHover({
              key: `${paneId}:${matched.indicatorId}:${matched.hit.label.id}:${matched.hit.tooltip}`,
              paneId,
              x: (matched.hit.left + matched.hit.right) / 2 + leftScaleWidth,
              top: matched.hit.top,
              bottom: matched.hit.bottom,
              text: matched.hit.label.text,
              tooltip: matched.hit.tooltip,
            });
          } else {
            this.onLabelHover(null);
          }
        } else {
          this.onLabelHover(null);
        }
      }
      if (at?.fromPointer) {
        this.syncedCrosshair = false;
        this.pointerCrosshairActive = true;
        this.events.crosshair(at.time !== null && this.document
          ? {
              time: at.time,
              price: price !== null && Number.isFinite(price) ? price : null,
              priceKey: crosshairPriceKey(this.document),
            }
          : null);
      } else if (at === null && this.pointerCrosshairActive) {
        this.pointerCrosshairActive = false;
        this.events.crosshair(null);
      }
    });
    view.onVisibleRange((range, interactive) => {
      this.onLabelHover?.(null);
      if (interactive) {
        this.keepCenterAt = null;
        if (this.clickGesture) this.clickGesture.moved = true;
        if (!this.pointerPressed && this.dragCoasting) this.lastCoastRangeAt = Date.now();
      }
      // The engine's range is logical; the backfill and start triggers count global rows (the axis head is only the first
      // bar while the origin is 0).
      const fromRow = range ? view.toRow(range.from) : null, toRow = range ? view.toRow(range.to) : null;
      if (fromRow !== null && fromRow < 30) this.backfill();
      else if (toRow !== null && this.view) {
        const shown = this.view.visibleBars(), feedNow = chartEntry(this.chartId)?.feed;
        if (shown && !shown.following && feedNow?.hasMoreAfter && toRow >= feedNow.bars.time.length - 30) {
          forwardChartHistory(this.historyHost());
        }
      }
      setAtStart(this.chartId, fromRow !== null && fromRow < 1);
      this.updateHistoryStart();
      this.updateAwayFromLatest();
      this.viewSync.send(this.view);
      this.orderFlow?.onVisibleRangeChanged();
      if (interactive && range && range.to >= 0 && this.events.visibleRange) {
        // Sync by real bars only: a runway view left of the first bar would otherwise broadcast extrapolated
        // times that land siblings at fake dates (the engine keeps to >= 1, so toTime(range.to) stays real).
        const startRow = Math.max(0, fromRow ?? 0);
        const fromTime = view.timeMap.toTime(startRow);
        const toTime = view.timeMap.toTime(toRow!);
        const centerTime = view.timeMap.toTime(Math.max(startRow, view.toRow((range.from + range.to) / 2)));
        if (fromTime !== null && toTime !== null && centerTime !== null) {
          this.events.visibleRange({ fromTime, toTime, centerTime });
        }
      }
    });
  }

  private showAlerts(): void {
    const instrumentId = this.document?.instrument.instrumentId;
    if (!this.view || !instrumentId) return;
    if (chartEntry(this.chartId)?.replay?.active) {
      this.view.setAlertLines([]);
      return;
    }
    this.view.setAlertLines(linesFromAlerts(Object.values(store.getState().alerts), instrumentId));
  }

  /** Submit a dragged alert price line to the backend, updating the store immediately on success to avoid stale revisions. */
  private moveAlert(alertId: string, price: number): void {
    if (chartEntry(this.chartId)?.replay?.active) {
      this.showAlerts();
      return;
    }
    const alert = store.getState().alerts[alertId];
    const update = alert ? withPrice(alert, price) : null;
    if (!update) { this.showAlerts(); return; }
    void post(this.ctx, "/alerts/update", update).then(
      updated => { upsertAlert(updated); },
      error => {
        this.showAlerts();
        this.onNotice?.(t("Alert"), message(error));
      },
    );
  }

  private format() { return shownFormat(chartEntry(this.chartId).feed.priceFormat, this.document?.display.precision); }

  /** Chart settings that are options of the built view: last price label and line, and the start-of-history edge. */
  private applyDisplay(document: ChartDocument): void {
    const scales = document.display.scales ?? {};
    this.view!.setLastPrice(scales.lastPriceLabel !== false, scales.lastPriceLine !== false);
    this.view!.setAlertLook(document.display.alertLine ?? {});
    this.view!.setCursorMode?.(cursorModeOf(document.display.cursorMode));
    this.view!.setPointerDotSuppressed?.(this.ui.tool !== null || this.ui.eraser === true);
    this.updateHistoryStart();
  }

  /** The long-press tooltip needs the chart's display switch and a pointer that is not drawing, erasing or marquee-selecting. */
  private longPressEnabled(): boolean {
    return !this.disposed
      && this.document?.display.longPressTooltip === true
      && this.ui.tool === null
      && this.ui.eraser !== true
      && this.ui.replayPick === null
      && !this.controller?.isInteracting();
  }

  /** The bar under a held press as tooltip text: its date/time (always shown) and OHLC/change/volume when it is a real bar. */
  private showValueTooltip(clientX: number, clientY: number): void {
    if (!this.view || !this.document) return;
    const hit = this.view.paneAt(clientX, clientY);
    if (!hit) return;
    const row = this.view.rowAtX(hit.x);
    if (row === null) return;
    const feed = chartEntry(this.chartId)?.feed;
    if (!feed) return;
    const { zone, dateOnly } = this.zone(this.document);
    const content = valueTooltipContent(feed.bars, row, this.format().precision, time => barTimeText(zone, time, dateOnly));
    if (!content) return;
    const rect = this.element.getBoundingClientRect();
    this.onValueTooltip?.({ x: clientX - rect.left, y: clientY - rect.top, content });
  }

  /** The start-of-history edge shows only once the loaded window reaches the true beginning of the instrument's
      history (nothing older to fetch, not a split window, not a replay), drawn at the first bar. Re-derived on
      range changes, document changes and history settles. */
  private updateHistoryStart(): void {
    if (!this.view || !this.document) return;
    const entry = chartEntry(this.chartId), feed = entry?.feed;
    if (!feed) { this.view.setHistoryStart(false); return; }
    this.view.setHistoryStart(historyStartVisible(entry?.replay?.active === true, {
      loaded: feed.loaded,
      partial: feed.partial,
      hasMoreBefore: feed.hasMoreBefore,
      limitReached: feed.limitReached,
      hasBars: feed.bars.time.length > 0,
    }));
  }

  private drawingOptions() {
    return {
      magnet: this.ui.magnet,
      weakRange: this.ui.weakRange,
      strongRange: this.ui.strongRange,
      keepDrawing: this.ui.keepDrawing,
      eraser: this.ui.eraser === true,
      defaults: () => drawingDefaults(this.document?.display),
      syncDrawings: () => Boolean(
        this.events.syncDrawings?.()
        && this.document
        && !BRICK_TYPES.includes(this.document.chartType),
      ),
    };
  }

  private applyScale(document: ChartDocument): void {
    const scale = document.display.scale ?? {};
    const view = this.view!;
    view.setScale({ mode: scale.mode ?? "regular", invert: scale.invert === true, side: scale.side ?? "right" });
    // The legend starts after a left price scale, and the jump-to-latest button clears a right price scale.
    view.schedule(() => {
      const parent = this.element.parentElement;
      if (!parent) return;
      parent.style.setProperty("--chart-scale-left", view.side === "left" ? `${view.axisWidth()}px` : "0px");
      parent.style.setProperty("--chart-scale-right", view.side === "right" ? `${view.axisWidth()}px` : "0px");
    });
  }

  // ── document & calendar ───────────────────────────────────────────────

  private documentChanged(chart: ChartState): void {
    const previous = this.document, document = chart.document;
    this.document = document;
    if (previous?.display.longPressTooltip !== document.display.longPressTooltip) this.longPress?.cancel();
    this.research.load(document, () => this.view);
    const seriesChanged = !previous || previous.series.seriesId !== document.series.seriesId;
    if (
      seriesChanged
      || document.chartType !== previous?.chartType
      || document.indicators !== previous?.indicators
      || document.panes !== previous?.panes
    ) {
      this.onLabelHover?.(null);
    }
    if (seriesChanged) {
      this.calendarExhaustedKey = null;
      this.partialSeriesId = "";
      this.avwapPrefixes.clear();
      this.avwapInflight.clear();
      const centre = visibleCenterTime(this.view) ?? this.keepCenterAt;
      // The store has already reset the feed for the new series, so the bars the view still shows are the ones to
      // clamp against (a runway view reads an extrapolated time with no data in any timeframe).
      const times = this.view?.barTimes?.() ?? chartEntry(this.chartId)?.feed.bars.time ?? [];
      this.keepCenterAt = keepsCenterOnTimeframe(document, {
        instrumentId: this.barsInstrument,
        timeframe: this.barsTimeframe,
      }) && centre !== null ? keptCenterTime(centre, times) : null;
      void chartAction(this.chartId, () => this.loadCalendar(document));
    } else if (document.drawings !== previous?.drawings) {
      this.ensureFutureCoverage();
    }
    if (!this.view) { if (chartEntry(this.chartId).feed.loaded && this.futureFor === document.series.seriesId) this.build(); return; }
    if (this.scaleStale()) { this.build(); return; }
    // A new main series drops what indicators hung on it (markers, price lines, bar colours): they are built again.
    const restyled = JSON.stringify(previous?.display.appearance) !== JSON.stringify(document.display.appearance);
    if (restyled) this.view.restyle(chartColorsWith(document.display.appearance));
    if (document.chartType !== previous?.chartType) this.view.setType(document.chartType, this.format());
    if (restyled || document.chartType !== previous?.chartType) this.series.rebuildAllIndicators();
    if (document.display.precision !== previous?.display.precision) this.view.setFormat(this.format());
    if (document.instrument.instrumentId !== previous?.instrument.instrumentId) {
      this.view.pointValue = positionUnits(document.instrument).pointValue;
      this.view.setNonNegativePrice(isNonNegativeAsset(document.instrument.assetClass));
      this.showAlerts();
    }
    this.applyDisplay(document);
    if (JSON.stringify(document.display.scale) !== JSON.stringify(previous?.display.scale)) this.applyScale(document);
    this.syncIndicators(false);
    this.orderFlow?.sync(document, this.ui.dom && this.activePane);
    const eventsFilterChanged = JSON.stringify(document.display.events) !== JSON.stringify(previous?.display.events);
    if (seriesChanged) this.eventMarks.clearCallbacks();
    if (seriesChanged || eventsFilterChanged || restyled) this.eventMarks.sync(document, seriesChanged || eventsFilterChanged, this.future);
    if (restyled || document.chartType !== previous?.chartType) this.research.sync(this.view, document, true);
  }

  private async loadCalendar(document: ChartDocument, anchorOrOptions?: number | CalendarLoadOptions): Promise<void> {
    const options: CalendarLoadOptions = typeof anchorOrOptions === "number"
      ? { anchorMs: anchorOrOptions }
      : (anchorOrOptions ?? {});
    const targetSeriesId = document.series.seriesId;
    if (this.calendarLoading && this.futureFor === targetSeriesId && options.existing !== undefined) {
      this.calendarLoadPending = true;
      return;
    }
    const epoch = ++this.calendarEpoch;
    this.calendarLoading = true;
    this.calendarLoadPending = false;
    try {
      const res = await loadCalendarFuture(this.ctx, this.chartId, document, options);
      if (this.disposed || this.document?.series.seriesId !== res.seriesId || epoch !== this.calendarEpoch) return;
      this.exchangeZone = res.zone; this.future = res.future; this.futureFor = res.seriesId;
      this.calendarAnchoredAt = res.anchoredOnBars ? res.last : null;
      const drawingMax = maxDrawingFutureTime(this.document, chartEntry(this.chartId)?.chart?.drawingGroup);
      this.calendarExhaustedKey = res.exhausted ? `${res.seriesId}|${res.last}|${drawingMax ?? ""}` : null;
      setExchangeZone(this.chartId, res.zone);
      if (!this.view || this.scaleStale()) {
        if (chartEntry(this.chartId).feed.loaded) this.build();
      } else {
        this.view.setFuture(res.future);
        if (this.eventMarks.hasLoadedEvents()) this.eventMarks.sync(this.document, false, this.future);
      }
    } finally {
      if (epoch === this.calendarEpoch) {
        this.calendarLoading = false;
        if (this.calendarLoadPending) {
          this.calendarLoadPending = false;
          this.ensureFutureCoverage();
        }
      }
    }
  }

  /** Dynamically page more calendar future bars when live bars consume headroom or a drawing reaches past loaded future coverage. */
  private ensureFutureCoverage(lastBarTime?: number): void {
    if (this.disposed || !this.document || this.document.instrument.calendarId === "24_7") return;
    const seriesId = this.document.series.seriesId;
    if (this.futureFor !== seriesId || this.future?.kind !== "calendar") return;
    const entry = chartEntry(this.chartId);
    const bars = entry?.feed.bars;
    const last = lastBarTime ?? (entry?.replay?.active && entry.replay.at !== null ? entry.replay.at : bars?.time[bars.time.length - 1]);
    if (last === undefined) return;
    const future = this.future;
    const startIdx = upperBound(future.open, last);
    const remaining = Math.max(0, future.open.length - startIdx);
    const lastFutureOpen = future.open.length > 0 ? future.open[future.open.length - 1] : null;
    const drawingGroup = entry?.chart?.drawingGroup;
    const drawingMax = maxDrawingFutureTime(this.document, drawingGroup);
    const needsRefill = remaining < FUTURE_LOW_WATER;
    const needsDrawingHorizon = drawingMax !== null && drawingMax > last && (lastFutureOpen === null || drawingMax > lastFutureOpen);
    if (!needsRefill && !needsDrawingHorizon) return;
    const exhaustedKey = `${seriesId}|${last}|${drawingMax ?? ""}`;
    if (this.calendarExhaustedKey === exhaustedKey) return;
    void chartAction(this.chartId, () => this.loadCalendar(this.document!, {
      anchorMs: last,
      minUntilMs: drawingMax,
      existing: this.future,
      existingZone: this.exchangeZone,
      drawingGroup,
    }));
  }

  private syncIndicators(all: boolean): void {
    const view = this.view!, document = this.document!;
    this.series.syncIndicators({
      view, document, visibleLayers: this.research.visibleLayers(document), format: this.format(), all, ui: this.ui,
      onResetResearch: () => this.research.clearRendered(),
      onSyncResearch: () => this.research.sync(view, document),
    });
  }

  /** The drawing group shown now, split by pane and filtered by per-timeframe visibility; hidden when toolbar hides all. */
  showDrawings(): void {
    const chart = chartEntry(this.chartId)?.chart;
    if (!this.view || !chart) return;
    this.series.showDrawings(this.view, this.ui, this.research.visibleLayers(chart.document));
  }

  // ── stream flush & history ────────────────────────────────────────────

  private readonly feedEvent = (event: FeedEvent) => {
    recordFeedEvent(this.pending, event);
    this.queueFlush();
  };

  private queueFlush(): void {
    if (!this.flushQueued) this.flushQueued = requestAnimationFrame(() => this.flushFeed());
  }

  private createFlushHost(): FeedFlushHost {
    const self = this;
    return {
      chartId: this.chartId, series: this.series,
      get view() { return self.view; },
      get document() { return self.document; },
      get futureFor() { return self.futureFor; },
      get calendarAnchoredAt() { return self.calendarAnchoredAt; },
      get barsSeries() { return self.barsSeries; }, set barsSeries(v) { self.barsSeries = v; },
      get barsTimeframe() { return self.barsTimeframe; }, set barsTimeframe(v) { self.barsTimeframe = v; },
      get barsInstrument() { return self.barsInstrument; }, set barsInstrument(v) { self.barsInstrument = v; },
      get barsBrick() { return self.barsBrick; }, set barsBrick(v) { self.barsBrick = v; },
      get partialSeriesId() { return self.partialSeriesId; }, set partialSeriesId(v) { self.partialSeriesId = v ?? ""; },
      get backfilling() { return self.backfilling; }, set backfilling(v) { self.backfilling = v; },
      get keepCenterAt() { return self.keepCenterAt; },
      setKeepCenter: (time: number | null) => { self.keepCenterAt = time; },
      clearKeepCenter: () => { self.keepCenterAt = null; },
      fetchOlder: (range: HistoryRange) => self.fetchOlder(range),
      documentChanged: chart => this.documentChanged(chart),
      scaleStale: () => this.scaleStale(),
      build: reset => this.build(reset),
      format: () => this.format(),
      reloadCalendarAnchored: (doc, lastTime) => { void chartAction(this.chartId, () => this.loadCalendar(doc, lastTime)); },
      ensureFutureCoverage: lastTime => this.ensureFutureCoverage(lastTime),
      syncIndicators: all => this.syncIndicators(all),
      syncComparisons: () => this.series.syncComparisons(this.view!, this.document!),
      syncResearch: force => this.research.sync(this.view!, this.document!, force),
      syncEventMarks: reload => this.eventMarks.sync(this.document, reload, this.future),
      showDrawings: () => this.showDrawings(),
      showFocus: () => this.showFocus(),
      resendView: () => this.viewSync.resend(this.view),
      onBarsReplaced: () => {
        this.orderFlow?.onBarsReplaced();
        this.view?.redrawDrawingLayers();
      },
      clearLabelHover: () => this.onLabelHover?.(null),
    };
  }

  private flushFeed(): void {
    this.flushQueued = 0;
    if (this.disposed) return;
    const pending = this.pending, document = this.pendingDocument;
    this.pending = createPendingFeedBatch();
    this.pendingDocument = null;
    if (flushFeedBatch(this.flushHost, pending, document)) return;
    // A window split across stream frames is still arriving: keep this frame (nothing was applied) and flush it
    // again with the whole window. The next piece queues the flush; a stream that dies mid-window reconnects with
    // a fresh replace, so the pending frame is never lost.
    this.pending = pending;
    this.pendingDocument = document;
  }

  private historyHost() {
    const self = this;
    return {
      ctx: this.ctx,
      chartId: this.chartId,
      get document() { return self.document; },
      get barsSeries() { return self.barsSeries; },
      get view() { return self.view; },
      get disposed() { return self.disposed; },
      get backfilling() { return self.backfilling; },
      set backfilling(v: boolean) { self.backfilling = v; },
      get backfillToken() { return self.backfillToken; },
      set backfillToken(v: number) { self.backfillToken = v; },
      showFocus: () => this.showFocus(),
      updateHistoryStart: () => this.updateHistoryStart(),
      settleKeepCenter: (completedRange?: HistoryRange, failed?: boolean) => this.settleKeepCenter(completedRange, failed),
      fetchOlder: (range: HistoryRange) => this.fetchOlder(range),
      onNotice: (title: string, detail: string) => this.onNotice?.(title, detail),
    };
  }

  private settleKeepCenter(completedRange?: HistoryRange, failed = false): void {
    const target = this.keepCenterAt;
    if (target === null) return;
    const feed = chartEntry(this.chartId)?.feed;
    if (!this.view || !feed || !feed.bars.time.length) {
      this.keepCenterAt = null;
      return;
    }
    const earliest = feed.bars.time[0];
    const needsAnotherFetch = !failed
      && target < earliest
      && feed.hasMoreBefore
      && !feed.limitReached
      && (!completedRange || !("to" in completedRange) || target < completedRange.to);
    if (needsAnotherFetch) {
      this.fetchOlder({ to: target });
      return;
    }
    this.keepCenterAt = null;
    // The window was never put on the engine (a timeframe switch waiting for history that did not come): take the
    // newest window now, with the place to keep (clamped to its earliest bar) as its centre.
    if (this.document && this.barsSeries !== "" && this.barsSeries !== this.document.series.seriesId) {
      this.build(false, target);
      return;
    }
    const latest = feed.bars.time[feed.bars.time.length - 1];
    if (!this.view.centerOn(Math.max(target, earliest), false) && target > latest) {
      this.view.centerOn(latest, false);
    }
    setAutoScale(this.chartId, true);
  }

  private showFocus(): void { showChartFocus(this.historyHost()); }
  private backfill(): void { backfillChartHistory(this.historyHost()); }
  private fetchOlder(range: HistoryRange): void { fetchOlderHistory(this.historyHost(), range); }
}
