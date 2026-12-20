/* One chart's stream data, held in place: bars, indicator rows and comparison values grow row by row; the chart view reads
   them directly. Listeners hear what changed so each piece redraws only itself. Document, status and errors go to the store. */
import { appendBars, barAt, emptyBars, putBar, truncateBars, type Bar, type Bars } from "./engine/bars";
import type { IndicatorData } from "./engine/indicatorView";
import { withDrawingChanges } from "./engine/pinePrimitives";
import type { PriceFormat } from "./engine/precision";
import type { ChartItem } from "./wire";

export type FeedEvent =
  /** A window change. `replace` means the series are set again from the feed (a new window, or a row inserted before the
      forming bar). Otherwise the rows moved in place and the shift fields say how: `prepended` rows were inserted at the
      oldest end, `droppedBefore` oldest rows are gone, and `droppedAfter` newest closed rows are gone (a `prepend`
      applying the sliding budget's evictions). Omitted means zero. */
  | { kind: "bars"; replace: boolean; prepended?: number; droppedBefore?: number; droppedAfter?: number }
  | { kind: "format" }
  /** `from`: the first row that changed (rows may arrive a frame after their bar). */
  | { kind: "indicator"; id: string; rebuild: boolean; drawings: boolean; from: number }
  /** `from`: the first row that changed (a comparison's rows may come after their bars). */
  | { kind: "comparison"; id: string; replace: boolean; from: number };

export interface ComparisonData { value: (number | null)[]; priceFormat: PriceFormat }

type BarsItem = Extract<ChartItem, { type: "bars" }>;
type IndicatorItem = Extract<ChartItem, { type: "indicator" }>;
type ComparisonItem = Extract<ChartItem, { type: "comparison" }>;

/** Bars held in memory per chart, mirroring the backend's resident budget (wire.RESIDENT_BUDGET).
 *  History itself is unlimited: past the budget the oldest rows drop (hasMoreBefore stays true and
 *  scrolling back re-fetches them), so this caps memory, not how far back the chart can go. */
export const MAX_BARS = 100_000;

export class ChartFeed {
  lastReceivedAt: number | null = null;
  bars: Bars = emptyBars();
  priceFormat: PriceFormat = { precision: 2, minMove: 0.01 };
  hasMoreBefore = false;
  /** The window slid back past the budget: Market has newer bars than the newest loaded one. */
  hasMoreAfter = false;
  limitReached = false;
  /** True while the latest replace is a temporary filling page before Market's full initial window arrives. */
  partial = false;
  /** The box of a brick type's bars (Point & figure draws its marks on it); null on other types. */
  boxSize: number | null = null;
  /** Bars arrived for this window yet (a chart shows nothing before its first replace). */
  loaded = false;
  private windowRows = 0;
  /** Live forming bar tracked separately from closed bars so delayed closed appends never collide with a newer forming tick. */
  private forming: Bar | null = null;
  private hasForming = false;
  get completeWindow(): boolean { return this.loaded && this.bars.time.length >= this.windowRows; }
  get isForming(): boolean { return this.hasForming; }
  get formingTime(): number | null { return this.hasForming && this.forming ? this.forming.time : null; }
  readonly indicators = new Map<string, IndicatorData>();
  readonly comparisons = new Map<string, ComparisonData>();
  private readonly listeners = new Set<(event: FeedEvent) => void>();

  listen(listener: (event: FeedEvent) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private emit(event: FeedEvent): void { for (const listener of this.listeners) listener(event); }

  private stripForming(): void {
    if (!this.hasForming) return;
    truncateBars(this.bars, Math.max(0, this.bars.time.length - 1));
    this.hasForming = false;
  }

  private applyForming(): void {
    if (!this.forming) return;
    const last = this.bars.time.length - 1;
    if (last >= 0 && this.forming.time <= this.bars.time[last]) {
      this.forming = null;
      this.hasForming = false;
      return;
    }
    putBar(this.bars, this.forming);
    this.hasForming = true;
  }

  takeBars(item: BarsItem): void {
    if (item.op !== "replace" && !this.loaded) return;
    const wasComplete = this.completeWindow;
    const rows: Bars = { time: item.time, closeTime: item.closeTime, open: item.open, high: item.high, low: item.low, close: item.close, volume: item.volume };
    let insertedBeforeForming = false;
    let prepended = 0;
    let droppedBefore = 0;
    let droppedAfter = 0;
    if (item.op === "replace") {
      // Indicator and comparison rows line up with the old window: until their own replace for this window arrives, each
      // row stands at its bar's place in the new one (Market's newest page, then its whole window: nothing blinks out), and
      // rows of bars the new window lacks go. Drawings place themselves by bar index and wait. In place: the chart's
      // indicator views hold these objects.
      const places = placesIn(this.bars.time, rows.time);
      for (const data of this.indicators.values()) {
        for (const columns of [data.values, data.colors]) for (const id in columns) columns[id] = moved(columns[id], places);
        data.drawings = null;
        data.barIndexOffset = 0;
      }
      for (const data of this.comparisons.values()) data.value = moved(data.value, places);
      this.forming = null;
      this.hasForming = false;
      this.bars = rows;
      this.priceFormat = item.priceFormat!;
      this.hasMoreBefore = item.hasMoreBefore === true;
      this.hasMoreAfter = item.hasMoreAfter === true;
      this.limitReached = item.limitReached === true;
      this.partial = item.partial === true;
      this.boxSize = item.boxSize ?? null;
      this.loaded = true;
      this.windowRows = item.windowRows ?? rows.time.length;
    } else if (item.op === "splice") {
      const beforeLen = this.bars.time.length;
      this.forming = null;
      this.hasForming = false;
      truncateBars(this.bars, item.start!);
      appendBars(this.bars, rows);
      // A splice that grows past the resident budget drops the oldest rows like an append does; row-indexed
      // indicator and comparison data follows the shift, and the whole-window rebuild is signalled to listeners.
      const drop = this.bars.time.length - MAX_BARS;
      if (drop > 0) {
        for (const column of barsColumns(this.bars)) column.splice(0, drop);
        for (const data of this.indicators.values()) {
          for (const column of [...Object.values(data.values), ...Object.values(data.colors)]) column.splice(0, drop);
          data.barIndexOffset = (data.barIndexOffset ?? 0) + drop;
        }
        for (const data of this.comparisons.values()) data.value.splice(0, drop);
        this.hasMoreBefore = true;
      }
      // A trim or an interior (older-than-tail) revision needs the listeners to rebuild, not just move the tail.
      if (drop > 0 || item.start! < Math.max(0, beforeLen - 1)) insertedBeforeForming = true;
    } else if (item.op === "prepend") {
      // A prepend is a whole page (the backend never splits one): insert its rows at the oldest end in place — the bars
      // object is shared with indicator views, so it is never replaced — then drop the rows the sliding budget evicted at
      // the newest end. The forming bar is stripped first so a tail drop counts closed bars, exactly like an append.
      this.stripForming();
      const closed = this.bars.time.length;
      prepended = rows.time.length;
      prependBars(this.bars, rows);
      shiftRowsBefore(this.indicators, this.comparisons, prepended);
      droppedAfter = Math.min(closed, Math.max(0, item.dropAfter ?? 0));
      if (droppedAfter > 0) {
        for (const column of barsColumns(this.bars)) column.splice(column.length - droppedAfter, droppedAfter);
        // Indicator and comparison rows are aligned to the bars: drop the rows of the evicted newest bars. A forming row
        // to re-apply sits after them and is not evicted, so the same count comes off at the shifted place.
        for (const data of this.indicators.values()) {
          for (const column of [...Object.values(data.values), ...Object.values(data.colors)]) column.splice(closed + prepended - droppedAfter, droppedAfter);
        }
        for (const data of this.comparisons.values()) data.value.splice(closed + prepended - droppedAfter, droppedAfter);
      }
      if (item.priceFormat) this.priceFormat = item.priceFormat;
      this.hasMoreBefore = item.hasMoreBefore === true;
      this.hasMoreAfter = item.hasMoreAfter === true;
      this.limitReached = item.limitReached === true;
      // A prepend is never split, so the whole-window row count a split replace announced moves with the rows added and
      // dropped here: a completed window stays complete, and a split replace still waits for the pieces it is missing.
      this.windowRows = Math.max(0, this.windowRows + prepended - droppedAfter);
      // Evicting the newest rows took the backend's forming bar with them: re-applying the old one would resurrect a candle
      // the feed has dropped (no tick can correct it while the window is away from the live tail).
      if (droppedAfter > 0) this.forming = null;
      this.applyForming();
    } else {
      const hadForming = this.hasForming;
      this.stripForming();
      const before = this.bars.time.length;
      const lastClosed = this.bars.time.length ? this.bars.time[this.bars.time.length - 1] : -Infinity;
      for (let index = 0; index < rows.time.length; index++) {
        if (rows.time[index] < lastClosed) continue;
        putBar(this.bars, barAt(rows, index));
      }
      // `dropBefore` is the sliding budget evicting the oldest rows; the local MAX_BARS cap does the same when the backend
      // did not (or could not) trim, so both are one front drop.
      const drop = Math.max(Math.max(0, item.dropBefore ?? 0), this.bars.time.length - MAX_BARS);
      if (drop > 0) {
        const remove = Math.min(drop, this.bars.time.length);
        droppedBefore = remove;
        for (const column of barsColumns(this.bars)) column.splice(0, remove);
        for (const data of this.indicators.values()) {
          for (const column of Object.values(data.values)) column.splice(0, remove);
          for (const column of Object.values(data.colors)) column.splice(0, remove);
          data.barIndexOffset = (data.barIndexOffset ?? 0) + remove;
        }
        for (const data of this.comparisons.values()) data.value.splice(0, remove);
        this.hasMoreBefore = true;  // dropped oldest rows stay reachable: extend() re-fetches them (no limit)
      }
      const appended = this.bars.time.length - before;
      this.applyForming();
      // Outside a split the window's whole-row count moves with the rows appended and the oldest rows dropped; while a split
      // replace is still arriving the pieces are its own rows and must not complete it early.
      if (wasComplete) this.windowRows = Math.max(0, this.windowRows + appended - droppedBefore);
      // A row inserted before the forming bar moves only the last rows: listeners cannot follow that as a window shift.
      insertedBeforeForming = hadForming && this.hasForming;
    }
    this.emit({
      kind: "bars",
      replace: item.op === "replace" || insertedBeforeForming || (!wasComplete && this.completeWindow),
      prepended: prepended || undefined,
      droppedBefore: droppedBefore || undefined,
      droppedAfter: droppedAfter || undefined,
    });
  }

  /** Market's price increment arrived after the bars: the format changes, the bars stay. */
  takePriceFormat(priceFormat: PriceFormat): void {
    this.priceFormat = priceFormat;
    this.emit({ kind: "format" });
  }

  /** The document revision that brought the series shown now, and the newest one the stream has sent. A commit's answer
      can come before the stream gets there; until it does, the stream's bars, rows and status are the old series'. */
  private seriesSince = 0;
  private streamAt = 0;
  get current(): boolean { return this.streamAt >= this.seriesSince; }
  streamReached(revision: number): void { this.streamAt = revision; }

  /** The chart now shows another series (from this document revision): nothing of the old one stays on screen while the
      new one loads. */
  reset(revision: number): void {
    this.seriesSince = revision;
    this.forming = null;
    this.hasForming = false;
    this.bars = emptyBars();
    this.hasMoreBefore = false; this.hasMoreAfter = false; this.limitReached = false; this.partial = false; this.loaded = false;
    for (const data of this.indicators.values()) Object.assign(data, { meta: [], values: {}, colors: {}, drawings: null, barIndexOffset: 0, coverage: null, received: false });
    for (const data of this.comparisons.values()) data.value = [];
    this.emit({ kind: "bars", replace: true });
  }

  takeUpdate(item: Extract<ChartItem, { type: "update" }>): void {
    this.lastReceivedAt = Date.now();
    if (!this.loaded) return;
    const lastClosedIndex = this.hasForming ? this.bars.time.length - 2 : this.bars.time.length - 1;
    if (lastClosedIndex >= 0 && item.bar.time <= this.bars.time[lastClosedIndex]) return;
    this.stripForming();
    this.forming = item.bar;
    this.applyForming();
    this.emit({ kind: "bars", replace: false });
  }

  takeIndicator(item: IndicatorItem): void {
    let data = this.indicators.get(item.instanceId);
    if (item.op === "replace" || !data) {
      // Every replace names behindChart and noScale; rows without a replace before them have no meta, so they draw nothing.
      let values = item.values;
      let colors = item.colors;
      let barIndexOffset = item.barIndexOffset ?? 0;
      const barCount = this.bars.time.length;
      const sliced = barCount > 0
        && item.time.length > 0
        && (item.time.length !== barCount || item.time[0] !== this.bars.time[0]);
      if (sliced) {
        const alignedValues: Record<string, (number | null)[]> = {};
        const alignedColors: Record<string, unknown[]> = {};
        for (const id of Object.keys(item.values)) alignedValues[id] = new Array(barCount).fill(null);
        for (const id of Object.keys(item.colors)) alignedColors[id] = new Array(barCount).fill("na");
        let shift: number | null = null;
        for (let row = 0; row < item.time.length; row++) {
          const index = this.rowOf(item.time[row]);
          if (index < 0) continue;
          if (shift === null) shift = row - index;
          for (const [id, col] of Object.entries(item.values)) alignedValues[id][index] = col[row];
          for (const [id, col] of Object.entries(item.colors)) alignedColors[id][index] = col[row];
        }
        if (shift !== null) barIndexOffset += shift;
        values = alignedValues;
        colors = alignedColors;
      }
      const next = { meta: item.meta ?? data?.meta ?? [], values, colors, drawings: item.drawings ?? null,
        barIndexOffset,
        // The range a slice carried: rows outside it are absent on purpose until their own slice arrives (protocol 8.3).
        coverage: sliced ? { from: item.time[0], to: item.time[item.time.length - 1] } : null,
        behindChart: item.behindChart ?? data?.behindChart ?? false, noScale: item.noScale ?? data?.noScale ?? false,
        received: true };
      // In place, so an indicator view built on this object sees the new rows when it rebuilds.
      if (data) Object.assign(data, next); else this.indicators.set(item.instanceId, next);
      this.emit({ kind: "indicator", id: item.instanceId, rebuild: true, drawings: false, from: 0 });
      return;
    }
    if (item.op === "splice") {
      for (const column of [...Object.values(data.values), ...Object.values(data.colors)]) column.length = item.start!;
    }
    let from = item.op === "splice" ? item.start! : this.bars.time.length;
    let applied = false;
    for (let row = 0; row < item.time.length; row++) {
      const index = this.rowOf(item.time[row]);
      if (index < 0) continue;
      applied = true;
      from = Math.min(from, index);
      for (const [id, values] of Object.entries(item.values)) (data.values[id] ??= [])[index] = values[row];
      for (const [id, colors] of Object.entries(item.colors)) (data.colors[id] ??= [])[index] = colors[row];
    }
    if (!applied && !item.meta && !item.drawings && !item.drawingChanges) return;
    // A live row's offset is the engine's own (rows it trimmed from its output); a non-replace item may only RAISE the
    // mapping, and never undo a negative one: a prepend made the mapping negative on purpose (the rows moved right while
    // the engine's x1 stayed), and forming ticks and appends carry offset 0 until the replace that recomputes the window.
    if (item.barIndexOffset !== undefined && item.barIndexOffset > Math.max(0, data.barIndexOffset ?? 0)) {
      data.barIndexOffset = item.barIndexOffset;
    }
    if (item.meta) data.meta = item.meta;
    if (item.drawings) data.drawings = item.drawings;
    if (item.drawingChanges && data.drawings) data.drawings = withDrawingChanges(data.drawings, item.drawingChanges);
    this.emit({ kind: "indicator", id: item.instanceId, rebuild: item.meta !== undefined, drawings: item.drawings !== undefined || item.drawingChanges !== undefined, from });
  }

  takeComparison(item: ComparisonItem): void {
    let from = 0;
    if (item.op === "replace") {
      // 2A sends a replace of only a slice: align its rows to the bars by time, like takeIndicator, so the values it does
      // not carry stay absent (null) around it. An unsplit whole window keeps the rows it came with.
      let value = item.value;
      const barCount = this.bars.time.length;
      if (barCount > 0 && item.time.length > 0 && (item.time.length !== barCount || item.time[0] !== this.bars.time[0])) {
        const aligned = new Array<number | null>(barCount).fill(null);
        for (let row = 0; row < item.time.length; row++) {
          const index = this.rowOf(item.time[row]);
          if (index >= 0) aligned[index] = item.value[row];
        }
        value = aligned;
      }
      // The same object stays: a comparison line drawn from it keeps reading it.
      const data = this.comparisons.get(item.comparisonId);
      if (data) Object.assign(data, { value, priceFormat: item.priceFormat! });
      else this.comparisons.set(item.comparisonId, { value, priceFormat: item.priceFormat! });
    } else {
      const data = this.comparisons.get(item.comparisonId);
      if (!data) return;
      from = this.bars.time.length;
      let applied = false;
      for (let row = 0; row < item.time.length; row++) {
        const index = this.rowOf(item.time[row]);
        if (index < 0) continue;
        applied = true;
        data.value[index] = item.value[row];
        from = Math.min(from, index);
      }
      if (!applied) return;
    }
    this.emit({ kind: "comparison", id: item.comparisonId, replace: item.op === "replace", from });
  }

  dropIndicator(id: string): void { this.indicators.delete(id); }

  /** Clear frozen indicator output when it enters a terminal error state and notify listeners to repaint. */
  clearIndicator(id: string): void {
    const data = this.indicators.get(id);
    if (!data) return;
    Object.assign(data, { meta: [], values: {}, colors: {}, drawings: null, barIndexOffset: 0, coverage: null, received: false });
    this.emit({ kind: "indicator", id, rebuild: true, drawings: true, from: 0 });
  }

  /** Rows line up one to one with the bars; binary search avoids O(N^2) on chunked 30k-bar replaces (-1 if stale/out-of-window). */
  private rowOf(time: number): number {
    const times = this.bars.time;
    let low = 0, high = times.length - 1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      const value = times[mid];
      if (value === time) return mid;
      if (value < time) low = mid + 1;
      else high = mid - 1;
    }
    return -1;
  }
}

/** The seven per-row columns of a window, in bars.row's order. */
function barsColumns(bars: Bars): (number | null)[][] {
  return [bars.time, bars.closeTime, bars.open, bars.high, bars.low, bars.close, bars.volume];
}

/** A prepend page's rows, in front of the window's first row. In place: the bars object is shared with indicator views. */
function prependBars(target: Bars, added: Bars): void {
  target.time.splice(0, 0, ...added.time);
  target.closeTime.splice(0, 0, ...added.closeTime);
  target.open.splice(0, 0, ...added.open);
  target.high.splice(0, 0, ...added.high);
  target.low.splice(0, 0, ...added.low);
  target.close.splice(0, 0, ...added.close);
  target.volume.splice(0, 0, ...added.volume);
}

/** Indicator and comparison rows are aligned to the bars by row index: rows inserted before the window move every row
    right by the same count, and the rows they lack stay absent (null values, "na" colours) until their own item arrives.
    Pine's bar_index drawings move with the rows too: a drawing is placed at logical `x1 - barIndexOffset` and its `x1` is
    the engine's row, so a bar that moved right by the inserted count needs the offset to move LEFT by it (a front drop is
    the mirror: the bar moves left, the offset grows by the dropped count). */
function shiftRowsBefore(indicators: Map<string, IndicatorData>, comparisons: Map<string, ComparisonData>, count: number): void {
  if (count <= 0) return;
  const values = new Array<number | null>(count).fill(null);
  const colors = new Array<unknown>(count).fill("na");
  for (const data of indicators.values()) {
    for (const column of Object.values(data.values)) column.splice(0, 0, ...values);
    for (const column of Object.values(data.colors)) column.splice(0, 0, ...colors);
    data.barIndexOffset = (data.barIndexOffset ?? 0) - count;
  }
  for (const data of comparisons.values()) data.value.splice(0, 0, ...values);
}

/** Where each old bar time stands among the new times (-1: not there); both ascend. */
function placesIn(old: number[], times: number[]): number[] {
  const places: number[] = [];
  let at = 0;
  for (const time of old) {
    while (at < times.length && times[at] < time) at++;
    places.push(times[at] === time ? at : -1);
  }
  return places;
}

function moved<T>(column: T[], places: number[]): T[] {
  const result: T[] = [];
  column.forEach((value, index) => { if (places[index] >= 0) result[places[index]] = value; });
  return result;
}
