# Bounded time axis with an origin offset (chart data window 2A — B2 / T4)

**Status:** design draft, 2026-12-14, **awaiting user confirmation before any code**. Branch `feat/chart-data-window-2`, HEAD `329f916` (2A + B1 fix, pushed, no PR).
**Decision:** on 2026-12-14 the user chose **A — change the architecture, do not change the acceptance rules**. T4 stays at 150 ms (Ryzen 3 3100 + production Lightweight Charts 5.3; fast-machine numbers do not count), and no proposal may relax it or re-word the scenario.
**Scope:** frontend rendering layer only. Backend, the chart stream protocol, the public contract, the feed's global row indexes and indicator values (T5) do not change.

## 1. Why the invariant has to go

Every LWC series `setData` re-merges the times of **all** series into one time scale, at roughly 0.8–1 µs per time point (round-16 measurement). The current invariant — *the time scale carries the times of every resident bar, so logical index = global bar index* — makes the merged point count equal to the resident window (`main` window + hidden `whitespace` = 100k rows + 500 future slots at 100k resident). Shrinking the visible series window only moves work from `main` to `whitespace`; the measured 50,000-row window application is **276–310 ms**:

| part | points | time |
|---|---|---|
| whitespace `setData` #1 | ~60,665 | ~70 ms |
| main `setData` | 50,055 | ~72 ms |
| whitespace `setData` #2 | ~50,445 | ~44 ms |
| window listeners (indicator views etc.) | — | ~90 ms |

The counter-experiment (main series over all 100k rows, no axis) measured 120–223 ms and worse frame gaps, so T2 windowing stays. The only remaining lever is to stop putting every resident row on the time scale.

## 2. Target model

### 2.1 Coordinate spaces

| space | definition | who may use it |
|---|---|---|
| **G** | global bar row: index into `ChartView`'s `Bars` / `ChartFeed` (0 … applied−1) | everyone outside the LWC boundary; **unchanged semantics** |
| **L** | LWC logical index on this chart's time scale: `L = G − originRow` | only `ChartView`, `chartViewNavigation` and the engine projections (`drawingLayer`, `pinePrimitives`, `researchLayer` readout, `priceLabels` baseline) |
| **S** | index inside one `setData` array / `series.dataByIndex`: `S = G − seriesFirstRow` | the series writers only |
| **T** | absolute UTC ms | everything (document anchors, sync payloads, `/charts/view`) |

**R1 — L never persists across frames.** Anything kept between frames is a G row (`store.hover`, the `TimeWindow` slot offset), a time (drawing anchors, sync payload, crosshair sync) or pixels (drag caches). L is recomputed from G and the current `originRow` at every use.
**R2 — every time written to any series is inside the axis.** Otherwise LWC unions it back into the time scale and the bound is silently defeated. This is a hard invariant checked by unit tests and by a dev-only assertion.
**R3 — one conversion home.** `ChartView` owns `originRow`, `axisEnd`, `toLogical(G)`, `toRow(L)`, and the row↔x helpers; `chartViewScale` pure functions take/return L only where named `*Logical`.

### 2.2 The axis

`ChartView` owns one axis:

- `originRow` — the G row of logical 0.
- `axisEnd` — exclusive G row at which the axis' **row** coverage ends (`originRow ≤ firstRow ≤ lastRow ≤ axisEnd ≤ applied`).
- future slots `[applied, applied + FUTURE_AHEAD)` are always on the axis (times only) so the crosshair, countdown, right margin and projected indicator points keep their future space.
- `main` series = rows `[firstRow, lastRow)` (T2 window, unchanged policy, ≤ 5 visible spans).
- `whitespace` series = axis rows `[originRow, firstRow) ∪ [lastRow, axisEnd)` plus the future slots. **This is the only place the old "all resident rows" list survived.**

Axis sizes:

- window = view + `WINDOW_SLACK_SPANS` (now 1, round 17 lever ②; originally 2) spans each side, capped at 5 spans (T2).
- axis lead/trail = `ceil(span / 4)`, at least 64 rows, each side — enough for one frame of kinetic panning; a pan that outruns it stalls for one frame at the axis edge and the refresh (same frame) restores it.
- future = `FUTURE_AHEAD` (500).
- At 10k visible (max zoom, 1m): main ≤ 50,000, axis ≈ 55,000 rows + 500 future slots, instead of 100,000 + 500.
- Snapshot/export mode keeps the old behaviour (origin 0, axis = every row) so exported images and tests are unchanged.

### 2.3 Who owns the origin and when it moves

`originRow` is written **only inside `ChartView`** (no other module may set it), in exactly these transitions. "Re-anchor" always means: capture the visible G range first (`G = originRow + L`), apply the new axis, then `setVisibleLogicalRange(G − originRow')` — never measure or infer a remap.

| event | originRow | axis rebuild | series writes | view |
|---|---|---|---|---|
| open / `setBars` with a new window | from the kept slot: `origin = max(0, window.first − lead)` | yes | main `setData`, whitespace `setData` | restore the kept slot (G anchor) or open at newest |
| **prepend n** (backfill page, budget slide) | `+= n` | only if the new rows enter the axis (origin would sit before them); then origin `−= n` back to the same L slot | none if outside the axis; otherwise whitespace only | unchanged — same bars keep the same L, **no remap measurement** |
| **dropBefore n** | `−= n` | only if the axis head left the bars | none / whitespace only | unchanged |
| **dropAfter n** (tail eviction under the budget) | unchanged (older rows keep their G) | yes if the axis tail left the bars | whitespace only | unchanged; if following, range shifts left by `n` (`nav.shift(−n)`) exactly like today |
| append (growing) | unchanged | extend `axisEnd` by the new rows when following; whitespace future tail follows | main `update` per row (unchanged) | following shifts by the new rows (unchanged) |
| **pan / zoom within the lead band** | unchanged | no | none | none |
| **pan crosses the axis lead edge** | `= max(0, viewFrom − lead)` | yes | whitespace `setData` (≤ lead+trail+future points) | re-anchor by G in the same frame |
| **window move** (view left the T2 band) | usually unchanged | no | main `setData` (≤5 spans) + listeners | none |
| **disjoint jump** (goto date, `resetView`, timeframe `keepCenter`, `anchorToLatest`, following return) | `= max(0, targetFrom − lead)` | yes | main + whitespace | place the target range (G→L) |
| `followWindow` returns to latest | unchanged unless the axis tail is short | maybe | main `update`/window move | following, right margin 0 |
| snapshot | 0 (all rows) | yes | as today | as today |

Examples that the design must keep green:

1. **prepend enters the window** (the B1 scenario): 5,000 rows arrive at G 0; every existing bar's G grows by 5,000; `originRow += 5,000`, so the visible L range does not move at all and the bars under it are the same bars. No `remap`, no `nav.shift` correction. If the prepend also enters the axis, the axis' first time moves back by 5,000 slots; the visible range is restored from the captured G range, which is exact by construction.
2. **prepend entirely before the axis** (a page loaded while the view is far from the head): only `originRow` and `applied` change; no `setData` at all.
3. **disjoint jump** (goto a far date): origin, axis and window are rebuilt around the target; the target time is converted once (`T → G` via `TimeMap`) and placed as `L = G − origin`.
4. **following back to the latest**: `anchorToLatest` places `lastRow = applied` (right margin 0) and the axis tail covers `applied + FUTURE_AHEAD`; the label/countdown/last-bar colour already read the feed's newest bar, so they stay correct.
5. **tail drop while following**: rows after `applied` are evicted; origin is unchanged and `nav.shift(−droppedAfter)` follows the new newest row, as today.

### 2.4 Runway (negative logical) on a bounded axis

- At the true head (`originRow === 0`) the left runway is unchanged: visible `L` may go negative down to `−leftRunwaySlots(span)`; `clampToRunway`, `computeWheelRange.minFrom` and `computeAnchoredRange` keep expressing it in L, converted from G.
- Away from the head (`originRow > 0`) there is no "before the first bar": the axis lead is the only blank. The runway clamp therefore applies **only when `originRow === 0`**; otherwise the axis refresh keeps the view inside the axis. `toRow(L)` may be negative only in the runway case; `visibleBars()` clamps to `[0, applied−1]` (it may report `from = 0` with the left edge still blank).
- `TimeMap.toTime(G)` keeps extrapolating before row 0 (unchanged); it is only called with G.

### 2.5 What may be updated incrementally and what is rebuilt whole

- **Incremental (no `setData`):** `originRow`/range re-anchoring, append while following (`main.update`), `dropBefore`/`dropAfter` number bookkeeping, and any prepend outside the axis.
- **Incremental (small `setData`):** whitespace on axis rebuild (lead+trail+500 points only).
- **Whole-window `setData` (allowed, bounded):** main series on a window move (`≤5 spans`) and on a disjoint jump; indicator/comparison series on their `onWindow` (also clamped to the axis, so their union with `main` does not grow the axis).
- **Forbidden:** any write with times outside `[axisStart, axisEnd)` ∪ future slots — including indicator `extraBars` future projection, `BarBackground`, Pine object labels, comparison points and research series. `endRow`/`firstRow` loops get a `clampToAxis()` helper.

## 3. Mapping inventory (per surface)

Line numbers are the 329f916 state; the full per-line inventory is in the review notes. "convert" = wrap in the origin conversion at the LWC boundary; "keep G" = no semantic change.

| surface | where | today | required |
|---|---|---|---|
| `ChartView.timeAtLogical` | `ChartView.ts:630-633` | `bars.time[logical]` else `timeMap.toTime` | rename/re-document as **G** input (`timeAtRow`), body unchanged; `timeAtX` converts x→L→G before calling it |
| `ChartView.timeAtX` / `freehandPoint` | `ChartView.ts:669-671, 638-647` | `coordinateToLogical` → `timeAtLogical`; fractional L → `timeMap.toTime` | convert: `toRow(round(L))`, `timeMap.toTime(L + originRow)` |
| `ChartView.visibleRange` / nav LWC reads | `ChartView.ts:129,221,271,335,420,455,568` | raw L | keep internal L, but every consumer gets G through `visibleBars()`; re-anchor after axis change |
| `chartViewScale.seriesWindow` / `windowNeedsRefresh` | `chartViewNavigation.ts:56-80` | G in, G out | **keep G** (window policy is G) |
| `chartViewScale.leftRunwaySlots` / `computeWheelRange` / `computeAnchoredRange` | `chartViewScale.ts:93-229` | G as L (`appliedBars`, `barCount`, `from < 0`) | convert inputs to L at the nav boundary; runway clamp only when `originRow === 0` |
| `computeFutureWhitespaceTimes` | `chartViewScale.ts:235-264` | every row outside the window + 500 future | **central change:** `(times, originRow, axisEnd, firstRow, lastRow, future, snapshot, brick)`; emit only axis rows outside the window + bounded future |
| `ChartView.setSeriesWindow` | `ChartView.ts:348-365` | hands rows over between series | keep handover, add axis clamp; the whitespace handover can no longer assume the axis holds every row |
| `ChartView.barsShifted` | `ChartView.ts:398-430` | measured `remap` + `nav.shift` | `originRow += prepended − droppedBefore`; range re-anchored by G; the `remap` measurement and its failure class **deleted** |
| `ChartNavigationController.keptWindow/restoredFrom/restoreWindow` | `chartViewNavigation.ts:327-382` | `fromLogical` absolute L | store a **slot offset** = `fromG − rowOf(anchorTime)`; restore `anchorRow + slotOffset` → G → L |
| `clampToRunway`, `visibleBars`, `isFollowing`, `isAwayFromLatest` | `chartViewNavigation.ts:246-253, 264-274, 615-621` | L vs `applied` | convert `applied`/`range` to G; `visibleBars()` keeps returning G |
| crosshair / readout | `chartViewNavigation.ts:528-543, 570-608` | pointer index = L, sync index = G; both feed `readoutListeners` | unify: always emit G; `showCrosshairAt` uses T and skips a time not on this axis (one frame) |
| `showTimes` / `syncDateRange` / `centerOn` / `syncCenterOn` / `anchorToLatest` | `chartViewNavigation.ts:391-419, 624-710` | T→G via `TimeMap` then used as L | convert G→L at the set-visible call; `centeredRange` clamp in G |
| `mainSeries.mainPoint` / `baselineValue` | `mainSeries.ts:65-86` | G | keep |
| `indicatorView` (plot/candles/fill/seriesOutput/markers/BarBackground) | `indicatorView.ts:174-182, 285, 393-467, 482-539, 556-585, 611-694` | G passed to `timeAtLogical`; `BarBackground` colour callback gets L | convert in `seriesOutput`/`point`/`rowMarkers` once; clamp `endRow`/`firstRow` to the axis; `BarBackground` callback + `count()` fixed |
| `comparisonView` | `comparisonView.ts:23-48` | G as L; `!` on `timeAtLogical` | convert; replace `!` with a null check; clamp loops to the axis |
| `chartViewOverlays` labels / last price / countdown / alert lines / history start | `chartViewOverlays.ts:89-93, 296-320`; `historyStartPrimitive.ts:72-86` | `visibleFrom` feeds L to `dataByIndex`; history start uses `timeToCoordinate` | `visibleFrom` → S (`G − seriesFirstRow`); history start placed via G→x helper and hidden when row 0 is off-axis |
| `priceLabels.firstValue` | `priceLabels.ts:184-190` | L → `dataByIndex` (already wrong when `firstRow > 0`) | pass S of the visible first row |
| `drawingLayer.toPixel/fromPixel/barAt` | `drawingLayer.ts:169-190` | `TimeMap.toLogical` (G) → `logicalToX` (L); `coordinateToLogical` → `snapTime` | convert both directions through the context's origin; magnet `bars[G]` bounds |
| `drawingLayer` AVWAP/regression projections | `drawingLayer.ts:345, 363-366` | `dataIndex` (G) → `logicalToCoordinate`; `range.to` (L) mixed with `toIndex` (G) | convert `dataIndex − origin`, `range.to + origin` |
| `pinePrimitives.logicalX/measure/BarBackground/trim predicates/label` | `pinePrimitives.ts:165-176, 226-240, 263-278, 314-410, 439-442` | G row fed to LWC L; `< 0` means "trimmed"; `dataByIndex(G)` | `toX(G − origin)`; trim against `originRow`; `dataByIndex(G − firstRow)` |
| `researchLayer.show` readout | `researchLayer.ts:160-167` | `onReadout` L indexed into `barTimes` | emits G from nav (no change here once nav is fixed) |
| `drawings/**` | anchors are absolute **times** (`types.ts:1-2`), controller is pixel-only | safe | no anchor change; `DrawingLayer` recreates geometry when `originRow` changes |
| `binding.ts` backfill/forward/atStart triggers and Date-range sync | `binding.ts:580, 608-633` | L compared with G counts; `timeMap.toTime(L)` | convert with `originRow`; sync stays **time-based** |
| `bindingHistory.buildViewSyncPayload` / `ChartViewSync.send` | `bindingHistory.ts:240-296` | `visibleBars()` (G) indexed into `barTimes()` (G) | keep; assert the two spaces are G; payload stays time-based |
| `bindingStream` prepend/drop flush | `bindingStream.ts:376-378` | `barsShifted` shifts the range | call the new `barsShifted` (origin absorbs); no range shift except following tail drop |
| `LayerChart.focus`, `panelCommands`, `ChartPanel`, orderflow/heatmap/footprint controllers | outside `engine/` | raw L against `bars.time` | convert via `ChartView` accessor (`rowAtLogical`, `logicalAtRow`, `xAtRow`) — no direct LWC logical maths outside the engine |
| `store.hover` / Legend / ObjectsPanel | `store.ts:47-48` | G | keep G; producer (nav) now emits G |
| `feed.ts` / `wire.ts` | prepend/drop, `barIndexOffset`, `/charts/view` | global rows, times | **unchanged** (fork boundary: this round does not touch them) |
| replay / projection / split-window hold | `binding.ts`, `bindingStream.ts`, `feed.ts` | whole-window `setBars`, times | unchanged; a held window never moves the origin (origin only moves on an applied `setBars`/feed event) |

## 4. T4 plan and levers

Expected cost after bounding (production LWC, 10k visible): axis ≈ 55k instead of 100.5k → every `setData` pays ~55% of today's merge cost; the window move stays one main `setData` (≤50k) plus the listener flush that scales with the same bounded window.

Measurement plan (same method as 2026-12-12: dev host + Vite + ego-lite + real OKX 1m, production LWC, in-app probes, 16 ms frame sampling): continuous 10k→100k at max zoom, record per-window-application duration and frame gaps; accept `p100 ≤ 150 ms`. Evidence in `output/ego/chart-window-2/`.

Levers, in order, all still inside T2 and the 150 ms rule:

1. `AXIS_LEAD` smaller (fewer whitespace points; more frequent axis rebuilds, each cheap).
2. `WINDOW_SLACK_SPANS` 2 → 1 (window = 3 spans = 30k rows at 10k visible; T2 allows up to 5 spans, so this is legal). More window moves, each smaller.
3. Defer the indicator/comparison window flush to the next frame (borrowed from `stash@{0}`, needs its own measurement; every frame must still be ≤150 ms and no visible gap may appear).

Not allowed: raising T4, changing the scenario, putting main back on the full axis, or adopting the bucketed axis from `stash@{0}` (incompatible with a bounded axis; it keeps the axis point count unchanged).

**Round 17 outcome (2026-12-14).** Lever ② is in: the series window is three visible spans (30,030 rows at
10,010 visible) and a window application's main `setData` dropped from p50 64.4 to 44.8–51.0 ms. Lever ③
was built, measured, and **reverted**: it does bring the frame budget to p100 146.7 ms, but the deferred
frame keeps the previous window's rows in the follower series while the axis (which equals the window at
slack 1) has already moved, so the content is painted one window shift out of place — measured as 5,400 to
10,800 rows (≈850–1,700 px) in single frames during a smooth pan, against zero for the inline write (A/B on
the same build; `output/ego/chart-window-2/T4-BOUNDED-AXIS.md`). With lever ② alone T4 is **186.6 ms
p100**, i.e. over budget: the levers in this section are exhausted and the next step needs a decision
(smaller window than T2's three spans, an axis that carries the union of the old and new window for the
deferred frame, incremental indicator writes, or a wider budget).

## 5. Failure fallback and rollback

- **Staged landing** (each stage keeps the gate green):
  1. **Origin plumbing, axis unbounded** (`originRow ≡ 0`, axis = all rows): add `originRow` + `toLogical/toRow` + row↔x helpers, convert every LWC-boundary site listed above, add unit tests with a **non-zero origin** (fake chart: `logicalToCoordinate`, `coordinateToLogical`, `visibleFrom`, `dataByIndex`). Runtime behaviour must be byte-identical (354 chart-frontend tests + full web suite + build).
  2. **Bounded axis**: whitespace emission, axis state machine, clamping, re-anchoring; unit tests for every row of the §2.3 table (prepend in/out of window, drop before/after, following re-entry, runway, disjoint jump, window move, snapshot).
  3. **Remove dead paths** (full-resident whitespace, `remap`, `fromLogical`) and land the perf path.
  4. **WS-29 in-app** (T4/B1/T1/T2/T5, 8 panes, drawings, `bar_index`, goto, timeframe) + independent review RV-8.
- **Rollback:** revert the stage's commits to `329f916`; the branch is never merged and no PR is opened before WS-29 passes. `originRow ≡ 0` + full axis is exactly today's behaviour, so the same code path can A/B the two modes with one constant.
- **Abort criteria:** if step 2 cannot preserve the slot at the runway or across prepends (proven by the §7 tests and in-app), stop, report measurements and the failing case, and do not relax T4.

## 6. Workstreams and write scopes (proposed; register in the WORKPLAN before building)

| id | deliverable | write scope | blocked by |
|---|---|---|---|
| WS-31a | origin state, axis state machine, whitespace, nav/scale conversion, engine core tests | `engine/{ChartView,chartViewNavigation,chartViewScale}.ts`, `engine/chartView.test.ts`, new `engine/boundedAxis.test.ts` | design confirmation |
| WS-31b | engine projections clamped/converted: indicator/comparison views, drawing layer, Pine primitives, price labels, overlays/history-start, research readout | `engine/{indicatorView,comparisonView,drawingLayer,pinePrimitives,researchLayer,priceLabels,chartViewOverlays,historyStartPrimitive}.ts` + their tests | WS-31a interface |
| WS-31c | binding/controllers/UI boundary: visible-range sync payloads, backfill triggers, hover, LayerChart/panel/orderflow/heatmap/footprint conversions | `chart/{binding,bindingStream,bindingHistory,timeframeCenter}.ts`, `chart/{LayerChart.tsx,orderFlowController.ts,heatmapController.ts,footprintController.ts}`, `panel/{panelCommands.ts,ChartPanel.tsx}` + tests | WS-31a interface |
| WS-32 | integration + in-app verification (WS-29 continuation) + evidence | `.agents-work/**`, `output/**` (gitignored) | WS-31a/b/c |
| RV-8 | independent review of the whole change | read-only | WS-31a/b/c |

`store.ts`, `feed.ts`, `wire.ts`, backend, contracts and `public/` are **not** in these scopes. Cross-boundary changes go to the Lead first.

## 7. Tests and acceptance

- Unit: every §2.3 row; origin arithmetic on prepend/drop; axis clamping of every series writer (`setData` with an out-of-axis time must fail the new assertion); nonzero-origin drawing round-trip (`toPixel`→`fromPixel`); crosshair/readout spaces unified; percent-scaled label base uses the right series index; T2 point cap unchanged (1,000 / 50,000).
- Regression: the 354 chart-frontend tests, full `npm --prefix web test`, `npm --prefix web run build` (typecheck), plus the B1 6-cycle in-app scenario (0 displacement) and the 2A/T5 value comparison.
- In-app acceptance (T4 primary): any frame attributable to window application ≤ 150 ms over 10k→100k at max zoom; no slot jump; T1/T2/T5 hold; 8 panes, drawings, `bar_index`, goto, timeframe switch at depth.
- Existing invariants that must not regress: T1 (harness: 894,849 B / 4 frames per page), T2 caps, T5 values, feed row indexes, protocol fixtures.

## 8. Decisions the user is asked to confirm

1. Replace the invariant "time axis carries every resident row / logical = global row" with the bounded-axis + origin model above, frontend only.
2. Accept the in-order levers in §4 (axis lead, `WINDOW_SLACK_SPANS` 2→1, deferred listener flush) — all inside T4/T2 — and that measurement decides which are needed.
3. Accept that a pan that outruns the axis lead may stall for one frame at the axis edge before the refresh lands (same visual class as today's whitespace pan; no jump, no data change).
4. Keep snapshot/export on the old full-axis behaviour.
