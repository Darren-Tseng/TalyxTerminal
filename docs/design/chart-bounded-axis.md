# Bounded time axis with an origin offset (chart data window 2A — B2 / T4)

**Status:** design confirmed and built through round 17 (WS-31a/b/c + C core `3b090b7`; lever ② `d647f24`; lever ③ built, measured and reverted `7cde092`). Branch `feat/chart-data-window-2`, pushed, no PR. **Round 18 — lever ③′ (union axis for the deferred frame) is implemented in `ChartView.ts` + `chartViewScale.ts` (unit tests in `chartView.test.ts`; user decision A, 2026-12-14); in-app T4/content measurement and independent review pending** — see the implementation notes under the Round 18 plan in §4.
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

**Decision (2026-12-14): the user chose A — the union axis for the deferred frame** (Round 18 plan below).

### Round 18 plan — lever ③′: the union axis for the deferred frame (user decision A, 2026-12-14)

**Status: implemented + in-app measured (2026-12-18); RV-9 follow-up fixes applied.** Lever ② stays (three-span window);
the deferred follower flush of lever ③ comes back **only together with a union axis**, so that the deferred frame is
correct. In-app (production LWC 5.3, Ryzen 3 3100; `output/ego/chart-window-2/R18-UNION-AXIS.md`): frame p50 80 ms,
p90 93–120 ms; run2 max 120 ms (0 frames >150), run1/run3 each had 1–2 frames of 160 ms from a GC pause inside a
single 30k-row `setData` — **T4 p100 ≤150 ms is not met in all three runs**; the 150 ms rule and the scenario are
unchanged. Implementation notes (what landed, and the places the plan's ordering needed a refinement):

- `UNION_AXIS_SPANS = 5` and `unionAxisWithinCap()` live in `chartViewScale.ts`; `ChartView.layoutAxis` takes a `defer`
  flag that only `moveWindow` (the window-follow task; `followWindow` schedules it for any range change that needs a
  window refresh — a pan/zoom, or a programmatic range change such as a synced chart or a small `centerOn`) passes. The
  gate is content-based, not interaction-based: the union must stay within the cap **and** the viewport's drawable rows
  (the engine's strict range `floor(from)` … `ceil(to)`, one row of margin for a partially drawn edge bar) must lie inside
  the rows the followers were last written for
  (`followerFirstRow`/`followerLastRow`, updated on every follower write, by `setBars`, and shifted by `barsShifted`),
  **and at least one follower series must be listening** (`windowListeners.size > 0`): with no indicator and no
  comparison nothing carries the previous window's rows, so the move is written synchronously (one main write anyway).
  A deferred frame leaves the followers on the previous window, so a viewport reaching past their rows would show no
  indicator/comparison lines over the newly exposed slice for one frame (the frame-N coverage gap independent review
  RV-9 B1 found); such a move falls back to the synchronous write. Explicit placements (`anchorToLatest`, `centerOn`,
  `syncCenterOn`, `showTimes`, `resetView`, `fitSnapshot`, `placeWindowFromView`/`placeFromTimes`, `setBars`,
  `barsShifted` with drops, snapshot) never pass `defer`; a range change they cause that still needs a window refresh
  may land through `moveWindow` later (Lightweight Charts applies `setVisibleLogicalRange` at its next draw), under the
  same union-cap + coverage gate. With `UNION_AXIS_SPANS = 5` a normal half-span pan (d ∈ (0.5, 1] visible spans) is
  covered and deferred, while a move of more than one visible span is synchronous even when its union is under the cap.
- `wantedAxis()` is the single formula for the axis a window wants; the deferred frame carries
  `[min(old origin, wanted origin), max(old axis end, wanted end))` and schedules `flushDeferred` for the next frame. A
  second deferred move in the same frame grows the union from the axis currently carried and the new wanted axis; the
  scheduled task is the same reference, so it stays one flush.
- **Shrink order refinement.** At the flush the axis fields (`originRow`/`axisEnd`) are set to the wanted axis *before*
  the follower write so the followers' `onAxis` clamp is the one a synchronous move would have: a Pine projection/offset
  row past the window cannot be written outside the axis this frame ends up carrying (R2). The engine's own time scale
  still holds the union rows on the whitespace series until the rebuild right after, and the followers' one-frame-old
  rows are replaced by their `setData` in the same task, so nothing is painted with a gap; the whitespace is rebuilt for
  the shrunken axis and `reanchor()` writes `G − newOrigin` last, as planned.
- **Whitespace coverage (RV-9 follow-up).** Frame N's union is carried by the new main window and the followers'
  one-frame-old rows together; `computeAxisWhitespaceTimes(..., coveredFirst, coveredLast, coveredAt)` leaves covered rows
  off the whitespace, and `extendFuture(followerFirstRow, followerLastRow, true)` **verifies** that a covered row is really
  on the engine's time scale after the main write (and is not a row the whitespace itself still carries). A chart without
  followers, or a script that trims or shifts its rows (`show_last`, `offset`), therefore leaves the uncovered union rows
  on the whitespace instead of dropping them off every series for a frame; the normal case (a plain plot follower)
  writes no whitespace on frame N.
- A pending deferral is resolved synchronously (followers written in the same task, scheduled flush cancelled) by a
  synchronous `layoutAxis`, by `setBars` (followers written for the new window once the new axis/main/whitespace are in
  place, before the placement reads the engine's range; a replace that throws before that leaves the queued flush pending
  for the next frame), and by a `barsShifted` that drops rows (followers written for the shifted window right after the
  state shifts, before the axis is re-laid). A pure `barsShifted` (no drops) shifts the union state and the follower
  coverage by the delta: with no deferral pending it only writes to the whitespace if the shifted times changed (they do
  not for a prepend) and leaves the window/axis rebuild to the window-follow task; with a deferral pending it resolves it
  as above. `flushBars`' multi-row replace goes through `setBars` and does not write the followers a second time when
  `setBars` already resolved the deferral. `dispose()` clears the frame tasks and the pending flag.
- **Shift ordering (in-app follow-up).** `barsShifted` no longer calls `layoutAxis` synchronously when the shifted view or
  window has left the axis: it schedules the window-follow task (`moveWindow`), which reads the range the re-anchor wrote
  in the next frame and places the window and its axis there (deferred when the viewport is covered and the union fits
  the cap, synchronous otherwise). Rebuilding the axis in `barsShifted` first wrote the shifted stale window's lead
  whitespace only for the follow task to replace it in the same frame: in-app that transient write plus the follow
  window's write made a backfill frame exceed T4. A shift that drops the newest rows (their removal moves the future
  slots on the whitespace) or that lands on a pending deferral keeps the synchronous axis work in `barsShifted`, alone in
  the event's frame: `layoutAxis` sets the wanted axis and writes the followers in that order (a drop with a pending
  deferral is therefore flushed on the shrunken axis, not on the shift's old union axis), a drop whose shift leaves
  nothing to re-lay still gets its moved future slots written, and a shifted window that is still due for a move queues
  the follow task. The frames that follow keep to one window or follower write each.
- Tests in `chartView.test.ts` (`union axis deferral`): two-frame R2 and visible rows, with the union carried by main +
  the followers' old rows and no whitespace write in the normal case; the whitespace carries only the union rows neither
  holds (and the rows a trimmed/shifted follower does not carry, verified against the engine's scale); no follower
  series → synchronous, one main write; coalescing (both moves keeping the viewport inside the followers' rows); union
  past the cap synchronous (a zoom-in whose viewport is covered but whose union is 600 rows > 5 × 100); a 1.5-span pan
  whose viewport reaches past the followers' rows synchronous with the coverage refreshed afterwards; a second
  same-frame move that leaves coverage/cap falling back synchronously; a disjoint jump synchronous; snapshot
  synchronous; pending resolved by a synchronous placement (`placeWindowFromView`, `resetView`) and by `setBars` /
  `flushBars` multi-row replace; `dispose()` cancel; pure shift + drop-with-shift; a dropped shift on a pending
  deferral flushing the followers on the wanted axis; a shift that leaves the window due queueing the follow task; a
  leftward pan where a follower projection past the window is clamped to the shrunken axis; the round-10 prepend case
  and the wall-backfill case placing the window and axis in the follow frame.

**Model.** A move that can be deferred keeps the previous window's rows in the follower series for one
frame, and that is correct as long as the axis carries them **and** the followers already hold rows for the whole
viewport (when deferral applies, below):

- **Frame N (the move).** `main` is written for the new window `[first, last)` as today. The axis is the
  **union** of the axis before the move and the axis the move wants (`origin = min(oldOrigin, newOrigin)`,
  `axisEnd = max(oldAxisEnd, newAxisEnd)`). The union rows are carried by the new main window and the
  followers' one-frame-old rows together; `whitespace` takes only union rows neither of them holds
  (`computeAxisWhitespaceTimes(…, coveredFirst = followerFirstRow, coveredLast = followerLastRow)`), so a
  normal move writes no whitespace at all (only the future slots are left, and their times do not change).
  `reanchor()` writes the visible range as `G − unionOrigin`. The follower rows already written are rows of
  the previous axis, which is inside the union: R2 holds, the engine unions nothing new, and the frame keeps
  the same absolute rows on screen.
- **Frame N+1 (the flush).** The axis state becomes the axis the window wants (recomputed as `layoutAxis`
  does) and every follower sets its data for the current window on it (their one-frame-old rows are replaced
  in the same task, while the whitespace series still carries the union rows until the rebuild below, so
  nothing is painted with a gap). Then `whitespace` is rebuilt for the shrunken axis, and `reanchor()` writes
  `G − newOrigin` — the same absolute rows. Drawings re-place on the next paint as on any origin change.
  (The pre-implementation plan said "flush first, then shrink"; setting the axis state before the follower
  write is what clamps a Pine projection/offset past the window to the shrunken axis — R2.)

**When deferral applies.** Only when the union axis stays within a cap of the visible span (`UNION_AXIS_SPANS = 5`,
T2's cap; a normal half-span pan grows the axis from ≈3 to ≈3.5 spans) **and** the new viewport's rows are inside the
rows the followers were last written for (so the deferred frame shows no gap in indicator/comparison lines over a newly
exposed slice). Every other case keeps the synchronous follower write of today: a move whose union exceeds the cap or
whose viewport reaches past the followers' rows (a jump, go to, timeframe switch, a zoom that leaves the old window far
away), a whole-window replace (`setBars`), any `barsShifted` that drops rows (the dropped rows may be rows the followers
still hold — flush them synchronously right after the state shifts, before the axis is re-laid), and snapshot/export
(axis = every row). Those keep today's behaviour and worst-case frame.

**Ordering and edge cases.**

- Coalescing: at most one deferred flush per frame; a second window move before the flush expands the
  union (old axis ∪ current axis) and the next frame shrinks once.
- Shrink order (implemented): the axis state is set to the wanted axis before the follower write so their
  `onAxis` clamp is the axis this frame ends up carrying; the follower write is followed by the `whitespace`
  rebuild and `reanchor`. The engine's own scale still holds the union rows on the whitespace series until that
  rebuild, and the followers' old rows are replaced in the same task: nothing is painted with a gap or outside
  the new axis.
- A pending deferral is cancelled by `dispose()`.
- `barsShifted` without drops shifts the whole state (origin, `axisEnd`, window, union) by the same delta;
  the old follower rows lie in the shifted union.
- `axisNeedsRefresh`, `windowNeedsRefresh` and `seriesWindow` are unchanged; between the move and its
  flush the union is the only extra state, and at rest the axis is what `layoutAxis` asks for (axis = window
  at slack 1 today).
- Both frames keep R2: every time written to any series is a row of the axis that frame carries — provided the
  followers really hold the rows they were last written for; frame N asks the engine's scale after the main write and
  puts any uncovered union row on the whitespace (RV-9 follow-up), and only counts the union as carried when at least
  one follower series is listening. The unit tests assert R2 for the union frame and the shrink frame.

**Expected cost.** Frame N: main `setData` (30k rows on a 30k–40k-row scale, ≈60–80 ms measured in-app) +
`whitespace` usually not written (the union is carried by main ∪ old followers) + `reanchor`. Frame N+1:
followers `setData` (30k rows, ≈40–70 ms) + `whitespace` for the shrunk axis (future only, not rewritten when
the times did not change) + `reanchor`. Measured in-app: frame p50 ≈80 ms, p90 ≈120 ms (production LWC 5.3,
Ryzen 3 3100; details in `output/ego/chart-window-2/R18-UNION-AXIS.md`). T4 (150 ms, unchanged) was measured in three
runs: run2 max 120 ms (0 frames >150), run1/run3 had 1–2 frames of 160 ms (main 141–145 ms: a GC pause inside the 30k-row
`setData`), so p100 ≤150 ms is met in one of three runs; the scenario and the budget are unchanged.

**Tests and acceptance.**

- Unit (`chartView.test.ts`, fake chart): a contiguous move → frame 1 writes main only (the union is carried by the
  new main window and the followers' one-frame-old rows; the whitespace gets only the union rows neither holds,
  verified against the engine's scale), followers not yet written, visible rows unchanged; next frame → followers
  written for the new window, axis shrunk, visible rows unchanged; every time written in both frames is a row of that
  frame's axis; disjoint/large move, `setBars` replace, drop-with-shift, the snapshot mode and a chart with no
  follower series stay synchronous (no union); two moves in one frame → one flush; `dispose` cancels the flush.
- In-app: the `r33.mjs` T4 scenario → every frame attributable to a window application ≤150 ms (p100,
  three runs), and the A/B content probe of `r34`–`r37` (engine `timeScale().getVisibleRange()` per frame)
  → max content advance per frame = the pan step, 0 frames >1,000 rows (the check that rejected lever ③);
  B1 12 wall cycles 0 displacement; T1/T2/T5 regressions; drawings, `bar_index`, goto, timeframe switch;
  independent review before commit.
- Write scope: `engine/ChartView.ts`, `chartViewNavigation.ts` or `chartViewScale.ts` (pure union helper),
  `engine/chartView.test.ts`, this document. `indicatorView`/`comparisonView` are unchanged (they only hear
  the listener one frame later). Evidence stays in `output/ego/chart-window-2/`.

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
5. **(2026-12-14, round 17 follow-up) T4: the user chose A — keep T4 at 150 ms with lever ② in the tree and
   add the union-axis deferral (lever ③′) described in §4.** Planned, not yet implemented.
