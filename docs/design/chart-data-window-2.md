# Chart data window, second stage — design and delivery plan

**Status:** phase 2A implemented 2026-12-12 (branch `feat/chart-data-window-2`, from the local `integration/chart-macos` base); T1/T2/T5 and B1 pass, T4 (B2) failed. On 2026-12-14 the user chose **A — change the architecture, keep T4 at 150 ms**: the next step is the bounded time axis with an origin offset, designed in [`chart-bounded-axis.md`](chart-bounded-axis.md). Phase 0 (WS-24) done; 2B and 2C stay conditional on D11-1 and D11-2.
**Owner when it starts:** Lead (integration, protocol, perf gate) + one backend builder, one frontend feed builder, one frontend view builder, one Pine builder; one independent reviewer.
**Prerequisite (amended 2026-12-12 — do not wait for the upstream merge):** round 10 (`f66eb38`) and round 12 (`4f0999d`) are pushed on `origin/feat/unlimited-bar-window`; the base is that branch merged with `origin/feat/macos-integration` (57 commits, 0 behind `main`, clean merge, only on this machine). Phase 0 measures on that base; once the macOS line lands upstream, merge `main` back and re-run `scripts/perf_chart_window.py` to confirm the baseline. The local base is never pushed and never opens a PR (its diff would otherwise contain the whole macOS line). The scope of this stage is frozen here: `feat/chart-data-window-2` is cut at that point, so anything merged into the base after this line is a separate concern.

## 1. What this stage is, and what it is not

Round 10 made the data window **correct and unbounded in reach**: a chart loads the latest 10,000 bars, pages older bars in growing segments, keeps at most `RESIDENT_BUDGET = 100,000` bars per feed and slides the window instead of refusing; the visible slot survives every prepend.

This stage changes **how the window is stored, transferred and computed**, so that the cost of one backfill step stops being proportional to the resident window. No user-facing feature changes. The user-visible contract stays: any date reachable, the view never jumps, indicators draw, live updates resume.

Out of scope: new data sources, Market's paging behaviour, alerts' latest-10,000 tap, `read_data`/export semantics, replay, drawings/indicators features, contracts and `public/`. The private chart stream item shapes are hand-mirrored in `frontend/wire.ts`; they change here, so a golden-fixture test must keep the two sides honest (no generated contract change).

## 2. Current cost model (planned 2026-12-11; re-measured by phase 0 on the pre-integrated base 2026-12-12)

The phase-0 numbers below come from `scripts/perf_chart_window.py` at 100,000 resident bars / 10,000-row page
(`output/perf/chart_window_baseline.json`, schema `talyx.chart_window_perf/1`; real `feeds.Feed`, real
`flows.bars_item`/`streams.split`, synthetic deterministic bars, no Market). Times are medians of five runs on a
busy 4-core machine; bytes and frames are exact.

| Quantity | Measured, 100,000-bar resident window | How measured |
|---|---|---|
| Closed bars in one `replace` (7 columns) | **6.02 MB**, **5 bridge frames**, orjson 22.8 ms | harness `residentReplace` |
| One indicator `replace` (2 plots, values + colours, 100k rows) | **4.72 MB**, **4 frames**, orjson 12.0 ms | harness `indicatorReplace` |
| One backfill step, 3 indicators | **≈20 MB of frames, ≈17 frames**, every step | sum of the above |
| Phase 2A prepend page (10,000 rows + meta, forecast) | **0.61 MB, 1 frame**, orjson 2.05 ms → **9.9× fewer bytes, 4 fewer frames** | harness `pageBackfill.forecastPrependPage` |
| One 2A backfill page as actually sent (prepend + 3 indicator slices) | **894,849 B (0.85 MiB), 4 frames**, every item one frame; today 20,191,018 B / 17 frames | harness `phase2a` (after 2A landed) |
| Prepend / append memmove (10k rows × 7 cols) | 1.73 ms / 1.78 ms (list slice insertion / extend) | harness `memmove` |
| Feed memory (Python objects, not RSS) | **31.2 MB per 100k rows, 312 B/row** (bar columns 240 B/row + None-filled orderflow columns 72 B/row); the Pine worker keeps another copy of the bars plus one values/colours set per instance; the frontend keeps a third copy | harness `footprint` |
| LWC main series rows | up to **100,000** (`firstRow … applied`); any window change rebuilds them with `setData` | `ChartView.allPoints()` |
| T2 target rows | 200 visible → **1,000**; 10,000 visible → **50,000** (`min(resident, 5 × visible span)`) | harness `t2` |
| Pine compute | **whole resident window recomputed** on every `replace` (engine `set_series` → worker restart of every script) | `PineLink.on_replaced` |
| Bridge frame budget | 1.5 MiB (`streams.FRAME_BUDGET`) | `backend/streams.py` |

The pattern is: one user gesture (another page of history) costs O(resident window) in traffic, LWC rebuild and Pine compute, even though only ~10,000 new bars arrived.

## 3. Goals and acceptance targets

Numbers are targets for phase 2A/2C; phase 0 re-measures them on the merged base and writes the real baselines into the WORKPLAN. A target that cannot be met must be reported, not silently relaxed.

- **T1 — traffic per page.** One backfill page (10,000 new bars) at 100,000 resident bars costs **≤ 3 MiB in total and no single item over one bridge frame**, independent of resident size; a normal view (≈200 visible bars) costs ≤ 1 frame. Today: 12–18 frames.
- **T2 — LWC rows.** The main series holds at most `min(resident, 5 × visible span)` rows (the window is the visible range plus a margin of 2 × visible span on each side, matching today's left rule); at today's maximum zoom-out (≈10,000 visible bars) ≤ 50,000 rows, and a normal view (≈200 visible bars) ≤ 1,000. Independent of resident history.
- **T3 — Pine compute per window/view change.** A window or viewport change recomputes at most `visible + warmup` bars (phase 2B; target warmup ≤ 5,000), p95 ≤ 250 ms in-app for 3 indicators, instead of the whole resident window.
- **T4 — end-to-end.** Continuous scroll from 10,000 to 100,000 bars (max zoom-out, 1m) shows no frame longer than 150 ms attributable to window application, no jump of the visible slot, and reaches the start with total traffic O(history) not O(history²). With phase 2C, the same holds at 300,000 resident bars.
- **T5 — no value drift in phase 2A.** For every indicator, the values delivered for the same time range are **identical** to today's full-window computation (exact value comparison test). Phase 2A may only change transport and rendering.
- **T6 — memory.** With phase 2C and a 300,000-bar budget, per-feed memory is ≤ 1.5 × today's 100k figure, and eviction is O(1) per chunk, not O(N) per page.

## 4. Target architecture

### 4.1 Stream protocol (private, `/streams/chart/<chartId>`)

- **`bars` gains `op: "prepend"`.** Carries only the newly loaded older rows (plus `priceFormat` when it changed) and `dropAfter` (how many newest rows the sliding budget evicted, 0 normally) and `windowRows`/meta flags as on `replace`. `append` gains `dropBefore` symmetrically. A `replace` stays for opening a series, a projection switch and a non-monotonic recovery.
- **Ordering is guaranteed per feed**: at most one mutation item in flight for a feed (the backend already serialises feed window mutations with `window_lock`); the frontend applies items in order and holds a split item until its window is complete (round 10 behaviour stays).
- **Indicator and comparison items may cover only a slice, with no new fields.** Each item's own `time` array already says which bars it has; the frontend aligns rows to bars by time (`feed.takeIndicator`, `placesIn`), so a slice needs no new alignment code — rows it does not carry stay absent (drawn as a gap) until a slice covering them arrives. Only `takeComparison`'s wholesale replace needs the same by-time alignment added. Phase 2A sends a slice around the visible range while still computing the whole window; phase 2B sends the slice the engine computed.
- **Golden fixtures.** `tests/fixtures/chart/stream/` holds JSON items produced by the backend (`prepend`, split `replace`, indicator slice, `append` with `dropBefore`); a Python test asserts the backend still produces them and a TS test feeds them through `ChartFeed`. This is the guard for a hand-mirrored protocol.

### 4.2 Backend feed storage (phase 2C, same owner as 4.1 backend work)

- Replace the seven parallel lists with **chunked columns**: 10,000-row chunks per column, a base row index and an ascending time array for binary search. Operations: `prepend(page)`, `append(page)`, `evict_before(n)` / `evict_after(n)` (whole chunks, O(1) per chunk), `slice(from_index, to_index)` (materialises lists only for consumers that need them: `bars_item`, Pine snapshot, alerts).
- Keep the observable feed contract unchanged: `has_more_before/after`, `start`, `cap` (`RESIDENT_BUDGET`), `replace`/`extend`/`extend_forward`/`refill` behaviour, `forming`, price format, `window_lock`.
- Invariants (unit-tested): times strictly ascending; total rows ≤ cap; eviction only removes whole chunks at the correct side and sets the matching `has_more_*`; a `prepend` never moves a row index that a consumer already read; `bars_item(feed, "replace", 0)` still equals the materialised window.
- Raise the budget only after this lands (decision D11-2), e.g. 300,000; the frontend constant follows via the same item or a settings-free constant bump.

### 4.3 Frontend feed

- `ChartFeed.takeBars` applies `prepend` by prepending the new rows in place (the `bars` object is shared with indicator views, so it must not be replaced), shifting indicator/comparison arrays by the same amount (they are aligned by row index) and applying `dropAfter` at the other end. `append` gets the symmetric `dropBefore`.
- `windowRows` / `completeWindow` keeps holding split `replace` items: a split `prepend` is allowed only if the backend emits it whole, or the frontend buffers it the same way. Prefer emitting a prepend page whole (10k rows ≈ 0.6 MB) and splitting only `replace`.
- Row-index arithmetic that currently assumes "prepend = whole new `replace`" (`barIndexOffset`, drawings by bar index, forming bar) must be re-derived from the applied item, not from a full rebuild.

### 4.4 View series window (two-sided)

- `ChartView` keeps `firstRow` (left) and adds `lastRow` (right): the main series holds `[firstRow, lastRow)`; bars outside are whitespace on the time scale for both sides (`computeFutureWhitespaceTimes` currently covers only the left side and future times — it gains the rows after `lastRow`).
- `moveWindow` follows the visible range on both sides with the T2 margin: **two visible spans each side** and no 1,000-bar floor (decision 2026-12-12: the legacy `2 × max(1000, span)` left rule gives 2,200 rows at 200 visible bars, which cannot meet T2's 1,000; T2 is the acceptance target, so the floor goes). Hysteresis keeps its shape: the window is rebuilt when the visible range leaves the `[span, 2 × span]` band on either side, one visible span is the unit. Prepending bars before `firstRow` does not touch the main series' `setData`; a prepend that enters the window shifts `firstRow`/`lastRow`/`applied` by the exact index delta on the in-place bars object (slot preserved exactly), and a replaced window still goes through round 10's `nav.restoreWindow`/`restoredFrom` anchor. Panning one visible span re-windows the series (≤5 spans of rows); T4's frame budget is the check on that, not a bigger margin.
- Indicators/comparisons read the view by row index; their series data is rebuilt only for the window they hold (their `onWindow` listeners already exist).
- **Following the newest bar keeps the right margin at zero.** `lastRow = applied` whenever `nav.isFollowing()` (and on every open, and after `anchorToLatest`); the right margin grows only when the user pans away, and shrinks back as they return, mirroring the left rule. This keeps `shiftVisibleRangeOnNewBar`, the right offset and the "open at the newest bar" behaviour untouched.
- Acceptance shape: no `setData` with more points than T2, on any gesture; the slot (bar time at the left edge + logical offset) is unchanged across prepend and append within one pixel.
- **Newest-bar labels leave the series.** Today the series always includes the newest bar, so `lastValueLabel(series)` and the countdown in `chartViewOverlays` read it directly. With a right-side window that bar can be outside the series; the last-price label, countdown and `syncMainPriceLineColor` must read the feed's newest bar (and its `closeTime`) instead of `series.lastValueData()`, or the scale shows the window's last bar while newer bars exist. Same for anything else that assumes `applied − 1` is on the series.

### 4.5 Pine compute window (phase 2B, decision D11-1)

- The worker computes `[computeStart, windowEnd]` where `computeStart = max(windowStart, visibleStart − warmup)`; `warmup` comes from an explicit declaration per indicator (`calc_bars_count` already reaches the engine for `request.security` feeds; extend it to the chart's own feed) with a default of 5,000 bars.
- The instance sends rows only for the computed window plus `from`/`to`; the crosshair/legend shows values only where rows exist; scrolling re-requests a slice after a short idle debounce (decision D11-3).
- Equivalence policy: indicators without cross-window state must match a full-window computation over the overlapping range (test). Cumulative indicators (`OBV`, `ta.cum`, cumulative delta) start from the compute window's first bar, exactly as they start from the resident window's first bar today — a documented behaviour change, which is why 2B is a separate, user-approved phase.

## 5. Deliverables and phases

| Phase | Deliverable | Workstream | Gate |
|---|---|---|---|
| 0 | Baseline re-measured on merged main; protocol spec + golden fixtures; perf harness committed | WS-24 (Lead) | baseline JSON + fixture files; harness runs |
| 2A-1 | Backend: `prepend`/`dropBefore`/`dropAfter` items, indicator slice delivery, split rules | WS-25 (backend) | target pytest + contract `--check` + i18n (no new strings expected) |
| 2A-2 | Frontend feed: apply incremental items, row-index bookkeeping | WS-26 (frontend feed) | target vitest + golden fixture test |
| 2A-3 | Frontend view: two-sided series window, whitespace both sides, slot preservation | WS-27 (frontend view) | target vitest + browser evidence |
| 2A-4 | Perf gate: T1/T2/T5 measured in-app | WS-24 | harness JSON + browser run |
| 2B | Pine compute window (conditional on D11-1) | WS-28 | equivalence tests + T3 |
| 2C | Chunked feed + LRU + budget raise (conditional on D11-2) | WS-25 second pass | T6 + T4 at 300k |
| — | Independent review | RV-7 | blocking/non-blocking list; author fixes |

Phase 2A must land as one shippable unit (transport and view are pointless apart: a prepend without the two-sided window still rebuilds 100k rows; the window without prepend still gets full replaces). 2B and 2C are independent follow-ups that can ship separately.

## 6. Verification plan

- **Backend unit:** prepend item shape (only new rows + drops, meta flags), split of an oversized prepend, `window_lock` serialisation, chunk invariants, eviction flags, `bars_item` equality with materialised window, non-monotonic window sequence tolerated (known round-10 issue gets a regression test here).
- **Frontend unit:** feed applies prepend/append/drops in place, indicator rows shift correctly, split-window hold still works, view window bounds (T2), slot preservation at left runway, right edge and with a view wider than the window (the round-10 regression cases).
- **Golden fixtures:** Python produces, TS consumes; both sides assert the same field set.
- **Perf harness (`scripts/perf_chart_window.py`, committed):** fake Market, build a feed to N bars via 10,000-bar pages; record per-page bytes, bridge frames, orjson time, Pine compute time, frontend-visible row counts; write JSON to `output/perf/`. Deterministic, no network.
- **In-app (ego-lite, real OKX data):** (a) 1m, max zoom-out, continuous scroll 10k → 100k → start and back to latest; (b) jump to a far date and back; (c) switch timeframe deep in history with "keep centre" on; (d) 8 panes open at 100k/300k, memory via `performance.memory` and the process RSS from `scripts.dev_host`; (e) indicator values identical (2A) or documented (2B). Screenshots and diag JSON under `output/ego/chart-window-2/` (gitignored).
- **Gates:** `ruff`, `npm --prefix web test`, `npm --prefix web run build` (typecheck), `scripts/contracts/generate.py --check`, `check_i18n.py --strict`, target backend pytest (quiet machine; `-m "not timing"`).

## 7. Risks

1. **Protocol drift** — the stream items are hand-mirrored; golden fixtures are mandatory, and `wire.ts` must be edited in the same commit as the backend.
2. **Newest-bar assumptions.** The last-price label, countdown and last-bar colour are sourced from the series' last value today; a right-side window removes the newest bar from the series, so they must be re-sourced from the feed (see 4.4) or the scale lies while history is on screen.
3. **Slot bugs at the new right edge** — round 10's jumping came from exactly this class; T2's window makes the cases different, not easier. The round-10 tests are the regression baseline.
4. **Transient indicator gaps** during scrolling between slice deliveries (phase 2B); mitigate with warmup ≥ 2 × visible span and an idle debounce, measure gap frequency in-app.
5. **Chunk index errors** (off-by-one at chunk boundaries, eviction on the wrong side) — property tests over random sequences of prepend/append/evict.
6. **Semantic change in 2B** — cumulative indicators differ by design; user decision required before building.
7. **Merge/move cost** — the branch must be cut from the post-macOS `main`; this stage touches the same chart files the macOS line may touch (chart frontend), so rebase/merge cost is real. Plan the chart files in one owner per file to keep conflicts mechanical.
8. **Kinetic scroll interaction** — mouse kinetic glide while a window is being applied may still look like movement; decide D11-4 before claiming T4.

## 8. Open decisions (needed before their phase)

- **D11-1 — Pine compute window.** Do we accept indicator values that depend on the visible window for cumulative indicators? Recommendation: ship 2A (transport + render, values identical) first, then decide 2B with the user using measured Pine cost from phase 0.
- **D11-2 — resident budget target.** 100,000 stays until 2C; 2C proposes 300,000 (memory T6) and then 1,000,000 only if measurements allow. Recommendation: 300,000.
- **D11-3 — viewport-driven re-computation policy** (idle debounce length, whether slices are re-sent during a drag). Recommendation: 150 ms idle, slice warmup 2 × visible span, no re-send while the pointer is down.
- **D11-4 — mouse kinetic scroll while a window loads.** Recommendation: keep upstream behaviour (round 10 decision), revisit only if in-app evidence shows it is mistaken for a jump.

## 9. Touch points

`modules/chart/backend/`: `wire.py` (budget/limits), `feeds.py` (window, chunks, eviction), `flows.py` (`bars_item`, indicator binding), `streams.py` (split, frame budget), `pine/{engine,worker,indicators,visible}.py` (compute window), `projection.py` (projected feeds' prepend), `orderflow.py`/orderflow feeds if they share the window path, `tests/unit/chart/{test_feeds_window,test_outbox,test_chart_flow,test_pine_*}.py`.
`modules/chart/frontend/`: `wire.ts` (item types), `feed.ts` (apply + row bookkeeping), `chart/{binding,bindingStream,bindingHistory}.ts` (apply/keep), `engine/{ChartView,chartViewNavigation,chartViewScale,mainSeries,indicatorView,comparisonView}.ts` (two-sided window), corresponding `*.test.ts`.
Docs/plan: `modules/chart/README.md` (Data window paragraph — remove the "planned next" sentence once shipped), `.agents-work/WORKPLAN.md`, this file.
