# Chart stream golden fixtures (WS-24)

The chart's private stream item shapes are **hand-mirrored**, not generated: the backend builders in
`modules/chart/backend/flows.py` and `modules/chart/backend/streams.py` produce them, and
`modules/chart/frontend/wire.ts` (read by `modules/chart/frontend/feed.ts`) declares what the
frontend expects. Nothing enforces the two sides agree, so these files freeze **today's** shapes and
both sides assert against them.

This is the "before" snapshot for the chart data window, second stage
(`docs/design/chart-data-window-2.md` §4.1/§6). Phase 2A adds `prepend`, `dropBefore`/`dropAfter`
and indicator/comparison slices; when that lands, regenerate these files and update the expected
field sets in both tests in the same commit.

## Regenerate

```powershell
& .\.venv\Scripts\python.exe -B -m tests.unit.chart.stream_fixtures --write
```

Without `--write` the command only lists the output paths. The generator is deterministic (fixed
times and floats, no clock, no randomness, no Market): it builds each item with the **real**
builders — `flows.bars_item`, `streams.split`, `IndicatorBinding.__call__`,
`ComparisonBinding.replace`/`main_appended`/`latest` and `ChartFlow.on_forming` — over a stub
`feeds.Feed` with eight fixed bars. Never hand-edit a fixture; change the generator and regenerate.

## Consumers

| Side | File | What it asserts |
|---|---|---|
| Backend | `tests/unit/chart/test_stream_fixtures.py` | Regenerates every item and compares it with the committed file (`json.load`), asserts an explicit field set per item (adding/removing/renaming a field fails), and asserts the file bytes are canonical (`json.dumps(indent=2, sort_keys=True)` + one trailing newline). |
| Frontend | `modules/chart/frontend/feed.streamFixtures.test.ts` | Loads the same files and feeds them through `ChartFeed`, asserting the state each item produces (bars/flags/window, split hold, indicator by-time alignment, comparison values, forming bar) and the same field sets. |

Run them with:

```powershell
& .\.venv\Scripts\python.exe -B -m pytest tests/unit/chart/test_stream_fixtures.py -q --basetemp=output/fixtures/pt
npm.cmd --prefix web test -- ../modules/chart/frontend/feed.streamFixtures.test.ts
```

## Files

All times are UTC milliseconds starting at `1700000000000` (2023-11-14T22:13:20Z), one minute apart.
The main series has eight closed bars `t0…t7` and a forming bar `t8`; the compared symbol has its own
closes at the same times.

| Fixture | Built by | Shape |
|---|---|---|
| `bars_replace.json` | `flows.bars_item(feed, "replace", 0, 6)` | Six closed bars, `priceFormat`, `hasMoreBefore`/`hasMoreAfter`/`limitReached`. **No `windowRows`** (see below). |
| `bars_append.json` | `flows.bars_item(feed, "append", 6)` | The two newer closed bars. No `start` (the backend only puts it on a splice). |
| `bars_splice.json` | `flows.bars_item(feed, "splice", 4)` | The revised tail from index 4, with `start: 4`. |
| `bars_replace_split.json` | `streams.split(...)` of the replace | A wrapper object, not a stream item: `{"frameBudget": 256, "pieces": [replace, append, append]}`. |
| `indicator_replace.json` | `IndicatorBinding.__call__` with op `replace` | `time` + two plots (`values.fast`/`values.slow`) + their `colors` + `meta` + `behindChart` + `noScale` + `barIndexOffset`. |
| `indicator_append.json` | `IndicatorBinding.__call__` with op `append` | The two plots for the two appended bars. Live rows carry no `meta`/`behindChart`/`noScale`. |
| `indicator_update.json` | `IndicatorBinding.__call__` with op `update` | The two plots for the forming bar. |
| `comparison_replace.json` | `ComparisonBinding.replace()` | The six window times, the compared closes and the compared symbol's `priceFormat`. |
| `comparison_append.json` | `ComparisonBinding.main_appended(6)` | The two appended times and the compared closes. No `priceFormat` on an append. |
| `comparison_update.json` | `ComparisonBinding.latest()` | The forming bar's time and the compared close. |
| `update.json` | `ChartFlow.on_forming(feed)` | The forming bar itself (`bar` object). |

Total is a few kilobytes: the golden set is meant to stay readable in a diff.

## Notes on the frozen shapes

* **`windowRows` is set by the emitter, not by `bars_item`.** `flows.bars_item` never puts
  `windowRows` on a bars item. Only `streams.split` adds it, and only to the first piece of a split
  bars replace, where it records the unsplit window size (`6` here). `ChartFeed.takeBars` therefore
  defaults `windowRows` to the row count for an unsplit replace, and uses the split value to keep
  `completeWindow` false until the last piece arrives.
* **A split replace is the replace plus appends.** `streams.split` keeps the meta/format/flags on the
  first piece only and cuts only per-row columns; the first piece carries `op: "replace"` and
  `windowRows`, the rest `op: "append"`. The pieces reassemble exactly into the unsplit item (the
  Python test asserts this).
* **The split budget is deliberately minuscule.** `SPLIT_FRAME_BUDGET = 256` in the generator makes
  the six-row replace come out in three two-row pieces without writing a large file. The real
  `streams.FRAME_BUDGET` is 1.5 MiB; the generated pieces are not representative of a real split's
  size, only of its shape.
* **`update.bar` has more keys than `wire.ts` declares.** `flows.on_forming` sends `feed.forming`
  verbatim, which is `bars.row(...)`: the seven OHLCV fields **plus** `buyVolume`, `sellVolume` and
  `delta` (`null` for a standard feed). `wire.ts`'s update bar type lists only the seven;
  `ChartFeed` ignores the extras. This is a real (harmless) mirror gap, recorded here and in both
  tests, not silently "fixed" in this workstream.
* **`bars_item` sends `hasMoreAfter` on a replace** as well as `hasMoreBefore`/`limitReached`, and
  no `start` on an append (only a splice gets `start`), although `wire.ts` declares `start` as
  optional on every bar op. Both are consistent with the current frontend, which reads them
  defensively.
* **Not frozen here:** `document`, `status`, `price_format`, `replay`, `navigate`,
  `indicator_error` items, orderflow column extras on bars, and the phase 2A shapes
  (`prepend`, `dropBefore`/`dropAfter`, slices). Add them to the generator, both tests and this
  table when they are built.
* **Forming-bar fields are copied, not invented.** `update.json` comes from the same
  `bars.row` helper the feed uses, so its extra orderflow keys match production.
