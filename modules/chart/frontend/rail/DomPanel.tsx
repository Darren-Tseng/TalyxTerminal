/* Independent right-hand DOM Ladder panel (TradingView style): live asks, mid/spread, bids, and bid/ask pressure bar.
   Clear and readable on every chart timeframe (1d, 1h, 1m) without squeezing onto the canvas price axis.
   Rows can be grouped into multiples of the instrument tick (1x = raw book; buys floor, sells ceil to the step),
   merging quantities first and trimming to the visible row count afterwards. */
import { useEffect, useMemo, useRef, useState } from "react";
import { TxIconButton, TxInput, TxSelect, type ModuleContext } from "@talyx/sdk";
import { useInstrumentCapabilities } from "../chart/capabilities";
import { fmtCompactQty } from "../engine/orderFlowPrimitives";
import { formatPrice, shownFormat, type PriceFormat } from "../engine/precision";
import { t } from "../i18n";
import { commit, setUi, useStore } from "../store";
import type { Display } from "../wire";

const ROW_HEIGHT_PX = 20;
const MID_BAR_HEIGHT_PX = 30;
const MIN_LEVELS = 8;
const DEFAULT_MAX_LEVELS = 20;
const MAX_LEVELS_CAP = 50;
/** Preset tick multiples offered by the DOM ladder; 1 is the ungrouped default. */
export const DOM_STEP_PRESETS = [1, 2, 5, 10, 20, 50] as const;
export const DEFAULT_DOM_STEP = 1;
export const MAX_DOM_STEP = 1000;
const PRICE_EPS = 1e-9;

export interface LadderRow {
  price: number;
  qty: number;
  cum: number;
  pct: number;
}

export interface LadderResult {
  rows: LadderRow[];
  total: number;
  best: number | null;
}

export interface LadderSummary {
  midDisplay: number | null;
  spread: number | null;
  spreadPct: number | null;
  bidShare: number;
}

/** A DOM tick multiple: a whole number from 1 to 1000; anything else reads as the default 1x. */
export function parseDomStep(raw: unknown): number {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= MAX_DOM_STEP ? raw : DEFAULT_DOM_STEP;
}

/** A typed custom multiplier: its integer value, or null while the text is empty, out of range or not a whole number. */
export function parseCustomDomStep(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return value >= 1 && value <= MAX_DOM_STEP ? value : null;
}

/** The chart's persisted tick multiple (`display.domStep`), 1 when absent or malformed. */
export function domStepOf(display: Pick<Display, "domStep"> | null | undefined): number {
  return parseDomStep(display?.domStep);
}

/** The display.update patch for a multiplier: 1 clears the key so the default reads back. */
export function domStepPatch(value: number): { domStep: number | null } {
  const step = parseDomStep(value);
  return { domStep: step === 1 ? null : step };
}

export function isPresetDomStep(value: number): boolean {
  return (DOM_STEP_PRESETS as readonly number[]).includes(value);
}

/** The price step for an instrument tick and multiplier, or null when the tick is unusable (no grouping). */
export function domPriceStep(tick: number | null | undefined, multiplier: number): number | null {
  if (tick === null || tick === undefined || !Number.isFinite(tick) || tick <= 0) return null;
  const raw = tick * parseDomStep(multiplier);
  return raw > 0 && Number.isFinite(raw) ? Number(raw.toPrecision(12)) : null;
}

/** Decimal places a price step needs, cleaning binary noise (0.05 * 3 reads as 0.15, not 0.15000000000000002). */
export function domStepDecimals(step: number | null | undefined): number {
  if (step === null || step === undefined || !Number.isFinite(step) || step <= 0) return 0;
  const text = Number(step.toPrecision(12)).toString().toLowerCase();
  const [mantissa, exponentText] = text.split("e");
  const dot = mantissa.indexOf(".");
  const fraction = dot === -1 ? 0 : mantissa.length - dot - 1;
  const exponent = exponentText === undefined ? 0 : Number(exponentText);
  return Math.max(0, fraction - exponent);
}

/** Shown decimals: Chart settings' precision and the step's own decimals, whichever is finer. */
export function domDisplayPrecision(market: PriceFormat, decimals: number | null | undefined, step: number | null | undefined): number {
  return Math.max(shownFormat(market, decimals).precision, domStepDecimals(step));
}

export function computeDomLevelsForHeight(bodyHeightPx: number): number {
  if (!Number.isFinite(bodyHeightPx) || bodyHeightPx <= MID_BAR_HEIGHT_PX) return MIN_LEVELS;
  const perSide = Math.floor((bodyHeightPx - MID_BAR_HEIGHT_PX) / (2 * ROW_HEIGHT_PX));
  return Math.max(MIN_LEVELS, Math.min(MAX_LEVELS_CAP, perSide));
}

function roundPrice(value: number, decimals: number): number {
  if (!Number.isFinite(value) || decimals <= 0) return Math.round(value);
  return Number(value.toFixed(Math.min(100, decimals)));
}

/** One level's price bin: asks round up, bids round down, with the same epsilon as Market's bin_order_book. */
function binPrice(price: number, step: number, side: "ask" | "bid", decimals: number): number {
  const units = side === "ask" ? Math.ceil(price / step - PRICE_EPS) : Math.floor(price / step + PRICE_EPS);
  return roundPrice(units * step, decimals);
}

function accumulateLadder(sorted: [number, number][], side: "ask" | "bid"): LadderResult {
  if (!sorted.length) return { rows: [], total: 0, best: null };
  const best = sorted[0][0];
  let running = 0;
  let maxQty = 0;
  const computed = sorted.map(([price, qty]) => {
    running += qty;
    if (qty > maxQty) maxQty = qty;
    return { price, qty, cum: running };
  });
  const total = running;
  const rows = computed.map(item => ({
    ...item,
    pct: maxQty > 0 ? Math.min(100, (item.qty / maxQty) * 100) : 0,
  }));
  // Asks display highest at top, best ask right above spread; bids display best bid right below spread.
  if (side === "ask") rows.reverse();
  return { rows, total, best };
}

export function buildLadderRows(
  levels: [number, number][],
  side: "ask" | "bid",
  maxLevels = DEFAULT_MAX_LEVELS,
  step: number | null = null,
): LadderResult {
  const valid = levels.filter(([p, q]) => Number.isFinite(p) && Number.isFinite(q) && q > 0);
  if (!valid.length) return { rows: [], total: 0, best: null };
  if (step !== null && Number.isFinite(step) && step > 0) {
    // Merge every level into its tick-multiple bin first, then trim to the visible rows.
    const decimals = domStepDecimals(step);
    const bins = new Map<number, number>();
    for (const [price, qty] of valid) {
      const key = binPrice(price, step, side, decimals);
      bins.set(key, (bins.get(key) ?? 0) + qty);
    }
    const sorted = [...bins.entries()]
      .sort((a, b) => (side === "ask" ? a[0] - b[0] : b[0] - a[0]))
      .slice(0, maxLevels);
    return accumulateLadder(sorted, side);
  }
  // Sort outward from the spread: asks ascending (best ask first), bids descending (best bid first).
  const sorted = [...valid].sort((a, b) => (side === "ask" ? a[0] - b[0] : b[0] - a[0])).slice(0, maxLevels);
  return accumulateLadder(sorted, side);
}

/** Mid, spread and pressure from the (possibly grouped) ladder rows' best bid / ask and totals. */
export function summarizeLadder(asks: LadderResult, bids: LadderResult): LadderSummary {
  const sp = asks.best !== null && bids.best !== null && asks.best >= bids.best ? asks.best - bids.best : null;
  // Always compute mid directly from this same order-book snapshot so it never inverts against best bid / best ask.
  const mid = asks.best !== null && bids.best !== null
    ? (asks.best + bids.best) / 2
    : asks.best ?? bids.best;
  const spPct = sp !== null && mid && mid > 0 ? (sp / mid) * 100 : null;
  const sum = asks.total + bids.total;
  const share = sum > 0 ? (bids.total / sum) * 100 : 50;
  return { midDisplay: mid, spread: sp, spreadPct: spPct, bidShare: share };
}

export function DomPanel({ ctx, panelId, chartId }: { ctx: ModuleContext; panelId: string; chartId: string }) {
  const entry = useStore(state => state.charts[chartId]);
  const document = entry?.chart?.document;
  const instrumentId = document?.instrument.instrumentId;
  const caps = useInstrumentCapabilities(ctx, instrumentId);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [levelsPerSide, setLevelsPerSide] = useState(DEFAULT_MAX_LEVELS);
  const step = domStepOf(document?.display);
  const [draftStep, setDraftStep] = useState(() => String(step));
  const stepEditing = useRef(false);

  const book = entry?.domBook ?? null;
  const priceStep = domPriceStep(entry?.feed.priceFormat.minMove, step);
  const precision = document && entry
    ? domDisplayPrecision(entry.feed.priceFormat, document.display.precision, priceStep)
    : 2;

  const persistStep = (value: number, typing = false) => {
    const patch = domStepPatch(value);
    if (typing) void commit(ctx, chartId, [{ type: "display.update", patch }], "domStep");
    else void commit(ctx, chartId, [{ type: "display.update", patch }]);
  };

  const setCustomStep = (text: string) => {
    setDraftStep(text);
    const parsed = parseCustomDomStep(text);
    if (parsed !== null) persistStep(parsed, true);
  };

  // Follow the stored multiplier (preset choice, undo, another chart) unless the custom box is being typed in.
  useEffect(() => {
    if (!stepEditing.current) setDraftStep(String(step));
  }, [step, chartId]);

  const hasRawBook = Boolean((book?.asks.length ?? 0) > 0 || (book?.bids.length ?? 0) > 0);

  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const update = (height: number) => {
      if (height <= 0) return;
      const next = computeDomLevelsForHeight(height);
      setLevelsPerSide(prev => (prev === next ? prev : next));
    };
    update(el.clientHeight);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(entries => {
      for (const item of entries) update(item.contentRect.height);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasRawBook]);

  const { asks, bids, midDisplay, spread, spreadPct, bidShare } = useMemo(() => {
    const a = buildLadderRows(book?.asks ?? [], "ask", levelsPerSide, priceStep);
    const b = buildLadderRows(book?.bids ?? [], "bid", levelsPerSide, priceStep);
    return { asks: a, bids: b, ...summarizeLadder(a, b) };
  }, [book?.asks, book?.bids, levelsPerSide, priceStep]);

  const hasData = asks.rows.length > 0 || bids.rows.length > 0;
  const noCapability = caps.loaded && !caps.liveOrderBook;

  return (
    <aside className="chart-dom-panel" aria-label={t("DOM ladder")}>
      <div className="chart-dom-head">
        <span className="chart-rail-title">{t("DOM ladder")}</span>
        {document && <span className="chart-dom-symbol">{document.instrument.displaySymbol}</span>}
        <span className="chart-tb-spacer" />
        <TxIconButton size="sm" icon="close" label={t("Close")} onClick={() => setUi(panelId, { dom: false })} />
      </div>

      {document && (
        <div className="chart-dom-step" style={{ flex: "none", display: "flex", alignItems: "center", gap: "var(--tx-space-1)", padding: "var(--tx-space-1) var(--tx-space-2)", borderBottom: "var(--tx-hairline) solid var(--tx-line)" }}>
          <span style={{ flex: "none", color: "var(--tx-text-3)", fontSize: "var(--tx-size-xs)", whiteSpace: "nowrap" }}>{t("Multiplier")}</span>
          <TxSelect aria-label={t("Multiplier")} value={isPresetDomStep(step) ? String(step) : "custom"}
            style={{ flex: "1 1 0", minWidth: 0, height: 24, paddingRight: 22, fontSize: "var(--tx-size-xs)" }}
            onChange={event => { if (event.target.value !== "custom") persistStep(Number(event.target.value)); }}>
            {DOM_STEP_PRESETS.map(value => <option key={value} value={String(value)}>{`${value}×`}</option>)}
            {!isPresetDomStep(step) && <option value="custom">{t("Custom")}</option>}
          </TxSelect>
          <TxInput aria-label={t("Custom tick multiple")} type="number" inputMode="numeric" numeric min={1} max={MAX_DOM_STEP} step={1}
            value={draftStep}
            style={{ flex: "0 0 50px", width: 50, height: 24, paddingInline: 6, fontSize: "var(--tx-size-xs)" }}
            onFocus={() => { stepEditing.current = true; }}
            onChange={event => setCustomStep(event.target.value)}
            onBlur={() => {
              stepEditing.current = false;
              const parsed = parseCustomDomStep(draftStep);
              setDraftStep(parsed === null ? String(step) : String(parsed));
            }} />
        </div>
      )}

      {noCapability ? (
        <div className="chart-dom-state chart-muted">{t("No live order book for this instrument")}</div>
      ) : book?.status === "error" && !hasData ? (
        <div className="chart-dom-state chart-alert-error" role="alert">
          {book.error || t("Order book unavailable")}
        </div>
      ) : !hasData ? (
        <div className="chart-dom-state chart-muted">
          {book?.status === "connecting" ? t("Connecting to order book…") : t("Waiting for order book updates…")}
        </div>
      ) : (
        <>
          <div className="chart-dom-cols">
            <span>{t("Price")}</span>
            <span>{t("Size")}</span>
            <span>{t("Total")}</span>
          </div>

          <div ref={bodyRef} className="chart-dom-body">
            <div className="chart-dom-side chart-dom-asks" aria-label={t("Asks")}>
              {asks.rows.map(row => (
                <div key={`a-${row.price}`} className="chart-dom-row" data-side="ask">
                  <span className="chart-dom-bar" style={{ width: `${row.pct.toFixed(1)}%` }} />
                  <span className="chart-dom-price">{formatPrice(row.price, precision)}</span>
                  <span className="chart-dom-qty">{fmtCompactQty(row.qty)}</span>
                  <span className="chart-dom-cum">{fmtCompactQty(row.cum)}</span>
                </div>
              ))}
            </div>

            <div className="chart-dom-mid">
              <span className="chart-dom-last">{midDisplay !== null ? formatPrice(midDisplay, precision) : "—"}</span>
              {spread !== null && (
                <span className="chart-dom-spread">
                  {t("Spread")} {formatPrice(spread, precision)}
                  {spreadPct !== null ? ` (${spreadPct.toFixed(2)}%)` : ""}
                </span>
              )}
            </div>

            <div className="chart-dom-side chart-dom-bids" aria-label={t("Bids")}>
              {bids.rows.map(row => (
                <div key={`b-${row.price}`} className="chart-dom-row" data-side="bid">
                  <span className="chart-dom-bar" style={{ width: `${row.pct.toFixed(1)}%` }} />
                  <span className="chart-dom-price">{formatPrice(row.price, precision)}</span>
                  <span className="chart-dom-qty">{fmtCompactQty(row.qty)}</span>
                  <span className="chart-dom-cum">{fmtCompactQty(row.cum)}</span>
                </div>
              ))}
            </div>
          </div>

          {book?.status === "error" && book.error && (
            <div className="chart-dom-banner chart-alert-error" role="alert">{book.error}</div>
          )}

          <div className="chart-dom-foot">
            <div className="chart-dom-pressure-labels">
              <span className="chart-dom-bid-label">{t("Bid")} {Math.round(bidShare)}% ({fmtCompactQty(bids.total)})</span>
              <span className="chart-dom-ask-label">({fmtCompactQty(asks.total)}) {Math.round(100 - bidShare)}% {t("Ask")}</span>
            </div>
            <div className="chart-dom-pressure-track">
              <span className="chart-dom-pressure-bid" style={{ width: `${bidShare.toFixed(1)}%` }} />
              <span className="chart-dom-pressure-ask" style={{ width: `${(100 - bidShare).toFixed(1)}%` }} />
            </div>
          </div>
        </>
      )}
    </aside>
  );
}
