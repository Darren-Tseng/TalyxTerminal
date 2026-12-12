# Chart private stream protocol (frozen baseline, 2026-12-12)

**Status:** §1–§7 are the baseline of the shapes *before* the data-window second stage (round 12, 2026-12-12); §8 is
phase 2A as implemented on 2026-12-12. Protocol changes land in the same commit as `modules/chart/frontend/wire.ts`
and the backend emitters; the golden fixtures below are the drift guard (the five 2A fixtures are listed in the
fixtures README).

This stream is **hand-mirrored, not generated**: `modules/chart/backend/{flows,streams}.py` emit it and
`modules/chart/frontend/{wire,feed}.ts` read it. Nothing in `public/` covers it, so a field added on one side and not
the other fails silently. Two guards exist:
1. `tests/fixtures/chart/stream/` — JSON items produced by the real backend builders, one file per item shape.
2. `tests/unit/chart/test_stream_fixtures.py` compares regenerated items with those files **including the exact field
   set**, and `modules/chart/frontend/feed.streamFixtures.test.ts` feeds the same files through `ChartFeed`. Adding a
   field to an emitter therefore fails both a Python and a TS test until the fixture is regenerated and the reader
   updated in the same commit.

## 1. Transport

- One chart's items go through an ordered queue (`streams.Outbox`); the kernel bridge carries them as frames.
- `streams.FRAME_BUDGET = 1536 * 1024` bytes (the bridge carries frames up to 2 MiB including its envelope).
- An item larger than one frame is split only when `op == "replace"` and it carries per-row lists (`split()`):
  per-row columns are cut; `ROW_KEYS = ("type", "instanceId", "comparisonId", "replay")` and every non-row field
  (meta, drawings, price format, flags) stay on the **first** piece; the first piece is `op: "replace"`, the rest
  `op: "append"`, and a split bars replace carries `windowRows = <full row count>` so the frontend can tell that the
  window is only whole once every piece arrived (`ChartFeed.completeWindow`).
- Ordering guarantees:
  - a bar's time is on the stream before any indicator or comparison row for that time;
  - no forming `update` goes out ahead of a `bars` replace/append/splice queued before it;
  - an unsent `update` (or indicator/comparison `update`) for the same instance and bar time is replaced in place by a
    newer one (`latest_key`), so a slow reader never gets a backlog of stale ticks.
- Everything is UTC milliseconds; bar columns are the seven parallel lists below.

## 2. Items (`wire.ts` `ChartItem`)

| type | ops | fields (baseline) |
|---|---|---|
| `document` | — | `revision, document, drawingGroup, canUndo, canRedo` |
| `bars` | `replace`, `append`, `splice` | `replay`, `time, closeTime, open, high, low, close, volume`, `sourceTime` (projected only), `start` (splice), and on replace: `priceFormat, hasMoreBefore, hasMoreAfter, limitReached, partial?, windowRows?, boxSize?` |
| `price_format` | — | `priceFormat` |
| `update` | — | `replay, bar{time, closeTime, open, high, low, close, volume}` |
| `status` | — | `state, problem, since, delayMinutes?` |
| `indicator` | `replace`, `append`, `update`, `splice` | `instanceId, replay, time[], values{plot: (number\|null)[]}, colors{plot: unknown[]}, start? (splice), meta?, behindChart?, noScale?, drawings?, drawingChanges?, barIndexOffset?` |
| `indicator_error` | — | `instanceId, code, message, line?` |
| `comparison` | `replace`, `append`, `update` | `comparisonId, time[], value[], priceFormat? (replace only)` |
| `replay` | — | `active, at, end` |
| `navigate` | — | `requestId, op, at/from/to/autoScale` |

Notes that are load-bearing:
- `windowRows` is the full window row count of a (possibly split) replace; it is **not** emitted by
  `flows.bars_item` itself — `streams.split` adds it to the first piece of a split replace. An unsplit replace has no
  `windowRows` and the frontend falls back to the row count it received.
- `partial` means "Market is still filling the initial window"; `hasMoreBefore` / `hasMoreAfter` mean history exists on
  that side (the resident budget can slide the window both ways; round 10).
- `barIndexOffset` shifts indicator rows left by that many bars after a window replace; the frontend aligns the rest by
  time (`ChartFeed.rowOf`, `placesIn`), so an indicator replace may arrive with a time array that differs from the
  current bars (the round-10 split-window hold).

## 3. Where each item is built

| item | builder |
|---|---|
| `bars` replace / append / splice | `flows.bars_item(feed, op, start, end, replay)` |
| split of any replace | `streams.split(item)` |
| `indicator` | `IndicatorBinding.__call__` (`flows.py`) from the Pine worker message |
| `comparison` | `ComparisonBinding.replace/main_appended/latest` (`flows.py`) |
| `update` | `ChartFlow.on_forming` |
| `document`, `status`, `price_format`, `replay`, `navigate` | `ChartFlow.document_item` / feed listeners / replay and navigation code |

## 4. Cost at a 100,000-bar resident window (measured 2026-12-11/12, synthetic, offline)

These are the numbers the second stage exists to change (T1/T2 in `docs/design/chart-data-window-2.md`):
bars replace 6.10 MB / ~4–6 frames; one 2-plot indicator replace 4.23 MB / ~3 frames; one backfill step with three
indicators ≈19 MB / 12–18 frames; the main series holds up to 100,000 rows and any window change rebuilds it with
`setData`. Phase 0 re-measures all of this with `scripts/perf_chart_window.py` on the integrated base and records the
JSON under `output/perf/`.

## 5. What phase 2A changes (implemented 2026-12-12; §8 has the final shapes)

- `bars` gains `op: "prepend"` carrying only the newly loaded older rows plus `dropAfter` (newest rows the sliding
  budget evicted); `append` gains `dropBefore` symmetrically. A `prepend` page is emitted whole (10,000 rows ≈ 0.6 MB)
  and is not split; `replace` stays for opening, a projection switch and a non-monotonic recovery.
- Indicator and comparison `replace` may cover only a slice: no new fields, the row's own `time` array says which bars
  it carries (the frontend already aligns by time), rows it does not carry stay absent until a slice covering them
  arrives.
- The frontend applies `prepend`/drops in place (the `bars` object is shared with indicator views, so it must not be
  replaced) and `ChartView` gains the right-side window `lastRow`.
- Invariants unchanged: at most one window-mutating item in flight per feed (`window_lock`), items applied in order, a
  split item held until its window is whole, and no row for a bar before that bar.

## 6. Golden fixtures

`tests/fixtures/chart/stream/` (regenerate with `python -m tests.unit.chart.stream_fixtures --write`; see its README):

| file | built by | shape |
|---|---|---|
| `bars_replace.json` | `bars_item(feed,"replace",0,6)` | six closed bars, price format, window flags; no `windowRows` (emitter-only) |
| `bars_append.json` | `bars_item(feed,"append",6)` | two newer rows; no `start` |
| `bars_splice.json` | `bars_item(feed,"splice",4)` | revised tail with `start: 4` |
| `bars_replace_split.json` | `split()` under a 256-byte budget | wrapper `{"frameBudget": 256, "pieces": [replace, append, append]}`; reassembles to `bars_replace.json`, first piece carries `windowRows: 6` |
| `indicator_replace.json` | `IndicatorBinding.__call__` replace | two plots' values and colours, meta, behindChart/noScale, barIndexOffset |
| `indicator_append.json`, `indicator_update.json` | same, append/update | rows added / the forming row |
| `comparison_replace.json`, `comparison_append.json`, `comparison_update.json` | `ComparisonBinding.replace/main_appended/latest` | values by time; priceFormat on replace only |
| `update.json` | `ChartFlow.on_forming` | the forming bar (`bar` object) |

Not frozen (coverage gaps, noted in the fixtures README): `partial: true`, projected `sourceTime`/`boxSize`, and the
`document`/`status`/`price_format`/`replay`/`navigate`/`indicator_error` items.

## 7. Drift found while freezing the baseline (2026-12-12)

Recorded, not silently normalised:
1. **`update.bar` carries three fields `wire.ts` does not declare** (`buyVolume`, `sellVolume`, `delta` — `null` for a
   standard feed). `flows.on_forming` sends `feed.forming` verbatim. `ChartFeed` ignores the extras, so it is harmless
   today, but `update.json` freezes all ten keys and both tests assert them rather than dropping the extras.
2. **`wire.ts` declares indicator `op: "splice"` and `ChartFeed.takeIndicator` handles it, but no backend emitter**
   produces it (the Pine worker calls `columns("replace"|"update"|"append")`). Unreachable branch: no fixture can be
   generated; 2A should either add the emitter or remove the branch.
3. **`start?` is declared on every bar op but `bars_item` only sets it for `splice`** (append carries none). Fine while
   optional; 2A's `prepend`/`dropBefore`/`dropAfter` must state their own rule explicitly.
4. **`windowRows` is emitter-only**: `bars_item` never sets it; `streams.split` adds it to the first piece of a split bars
   replace. `ChartFeed` defaults it to the row count for an unsplit replace.
5. Phase 2A's `prepend`/`drop*`/slice shapes are deliberately absent: these fixtures are the "before" snapshot.

## 8. Phase 2A additions (implemented 2026-12-12)

These are the exact shapes 2A was built against; the emitters (`flows.bars_item`, `visible_slice`) and
`ChartFeed`/`ChartView` implement them. They are added to `wire.ts`, the emitters, the fixtures and both tests in
the same commit as their first use.

### 8.1 `bars` op `prepend`

```json
{"type": "bars", "op": "prepend", "replay": false,
 "time": [...], "closeTime": [...], "open": [...], "high": [...], "low": [...], "close": [...], "volume": [...],
 "priceFormat": {...}, "hasMoreBefore": true, "hasMoreAfter": false, "limitReached": false, "dropAfter": 0}
```

- Carries **only the newly loaded older rows** (one Market page, 10,000 rows ≈ 0.6 MB, one bridge frame); never split.
- `dropAfter`: how many rows the sliding budget removed from the newest end in the same step (0 normally). The window
  becomes `prependRows + oldRows - dropAfter` rows.
- `priceFormat` rides along only when it changed; `hasMoreBefore`/`hasMoreAfter`/`limitReached` are the state after the
  step. `partial` does not apply to a prepend. No `windowRows`: a prepend page is whole on arrival.
- Frontend applies in place: insert rows at index 0, shift every indicator/comparison column by the same count (they are
  row-index aligned), then drop `dropAfter` at the end (do not replace the `bars` object: indicator views hold it).
- Ordering: at most one window-mutating item in flight per feed (`window_lock`); the backend emits it whole.

### 8.2 `bars` op `append` gains `dropBefore`

Symmetric: newer rows appended, `dropBefore` = rows the budget removed from the oldest end (0 normally). `replace` keeps
no drop fields. `splice` keeps `start` only.

### 8.3 Indicator and comparison slices (no new fields)

A `replace` may cover only a slice of the window: its own `time` array says which bars it has; rows it does not carry are
absent on the frontend (the existing by-time alignment fills them `null`/`"na"`). Nothing else changes: `meta`,
`behindChart`, `noScale`, `barIndexOffset`, `drawings` stay on the item.

- 2A still computes the whole window; it only **sends** `[sliceStart, sliceEnd)`.
- Slice rule: `slice = [visibleStart − 2 × visibleSpan, visibleEnd + 2 × visibleSpan)` clamped to the window, at least
  `2,000` rows, and at most the whole window. A normal view (≈200 visible) floors at 2,000 rows ≈ 95 KB per indicator, so
  a backfill page is the bars page plus three slices ≈ 0.9 MB (measured 894,849 B / 4 frames), well inside T1's 3 MiB /
  one-frame-per-item budget.
- A pan that leaves the last sent slice re-sends it, debounced 150 ms (D11-3 policy until 2B lands); while re-sending the
  previous rows stay as they are — absent rows draw as gaps only between the slice edge and the visible range. The feed
  records the range each sliced replace carried (`IndicatorData.coverage`) so consumers never read absent-on-purpose rows as
  missing data (the tick-mode legend note).
- Before a chart's own `/charts/view` arrives, slices use `DEFAULT_VIEW = {"bars": 200}`; on opening a chart saved at a
  wide zoom the indicator area can show gaps for the 150 ms until the view-driven slice arrives. Documented, not a 2A bug.
- A prepend whose `dropAfter` evicts the newest rows takes the feed's forming bar with them (the backend clears it in the
  same step); the frontend must clear its own forming bar rather than re-apply it.
- `comparison` replace gains the same by-time alignment on the frontend (`ChartFeed.takeComparison`), because today it
  replaces `value` wholesale against the main window.
- Indicator `splice` stays unreachable until an emitter exists (finding 2 in §7): 2A either adds it or removes the branch;
  it is not part of the slices.

### 8.4 Unchanged

`replace` is still what opens a series, a projection switch and a non-monotonic recovery; the split rules (`windowRows`,
first piece replace, rest appends) stay; `update` stays the forming bar; per-feed ordering guarantees stay. T5 (no value
drift in 2A) is tested at the **transport** level: the same synthetic window goes through the old full-window emission
and the sliced one and every value/colour at the same time is compared. No engine or worker file changed in 2A, so there
is no compute-side drift path; a real-Pine equality run is WS-29/browser work.
