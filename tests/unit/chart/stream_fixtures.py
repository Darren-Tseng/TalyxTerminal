"""Golden fixtures for the chart stream's private item shapes, built by the real backend builders.

The chart stream items are mirrored by hand between modules/chart/backend/flows.py,
modules/chart/backend/streams.py and modules/chart/frontend/wire.ts, so a shape change can drift
silently. This module freezes today's shapes as JSON under tests/fixtures/chart/stream/;
tests/unit/chart/test_stream_fixtures.py regenerates them and compares byte for byte, and
modules/chart/frontend/feed.streamFixtures.test.ts feeds the same files through ChartFeed.

Deliberately deterministic: fixed times and floats, no randomness, no clock. Regenerate after an
intentional protocol change:

    python -m tests.unit.chart.stream_fixtures --write
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

from modules.chart.backend import bars as wire_bars
from modules.chart.backend import flows, streams
from modules.chart.backend.feeds import Feed
from modules.chart.backend.flows import (
    ChartFlow,
    ComparisonBinding,
    IndicatorBinding,
    bars_item,
)

ROOT = Path(__file__).resolve().parents[3]
FIXTURES = ROOT / "tests" / "fixtures" / "chart" / "stream"

PRICE_FORMAT = {"precision": 2, "minMove": 0.01}
BASE_TIME = 1_700_000_000_000  # 2023-11-14T22:13:20Z
STEP_MS = 60_000
TIMES = [BASE_TIME + index * STEP_MS for index in range(8)]
FORMING_TIME = TIMES[-1] + STEP_MS

# Small enough that the 6-row replace comes out in several pieces; see the fixtures README.
SPLIT_FRAME_BUDGET = 256

# The two slice fixtures come from a twelve-bar window cut by the real slice rule. That rule keeps
# at least 2,000 rows, which on a twelve-bar window would always be the whole window, so the
# generator lowers the floor while it builds them (as it lowers FRAME_BUDGET for the split item).
SLICE_FIXTURE_MIN_ROWS = 4
SLICE_WINDOW = 12
PREPEND_STEP_COUNT = 2
SLICE_TIMES = [BASE_TIME + index * STEP_MS for index in range(SLICE_WINDOW)]
PREPEND_TIMES = [BASE_TIME - (PREPEND_STEP_COUNT - index) * STEP_MS for index in range(PREPEND_STEP_COUNT)]
SLICE_LEFT, SLICE_RIGHT = 5, 6  # the visible bars of the slice fixtures: rows [5, 7) of the window

INDICATOR_ID = "bb-2"
COMPARISON_ID = "cmp-eth"
FAST, SLOW = "fast", "slow"
FAST_COLOR, SLOW_COLOR = "#2962FF", "#FF6D00"

# The backend's indicator replace carries its meta on the first frame; live rows only their values.
INDICATOR_META = [
    {"id": FAST, "kind": "plot", "title": "Fast"},
    {"id": SLOW, "kind": "plot", "title": "Slow"},
]


def _main_columns() -> dict:
    """Eight closed bars of one series, as flows.bars_item slices them."""
    return {
        "time": list(TIMES),
        "closeTime": [time + STEP_MS for time in TIMES],
        "open": [100.0, 100.5, 101.0, 100.75, 101.25, 101.5, 102.0, 102.25],
        "high": [100.9, 101.2, 101.6, 101.4, 101.9, 102.1, 102.6, 102.9],
        "low": [99.6, 100.1, 100.5, 100.3, 100.8, 101.1, 101.5, 101.9],
        "close": [100.5, 101.0, 100.75, 101.25, 101.5, 101.9, 102.25, 102.5],
        "volume": [12.5, 8.25, 15.0, 9.75, 11.5, 7.0, 13.25, 10.0],
    }


def _comparison_columns() -> dict:
    """The compared symbol's closes at (and past) the main bars' times."""
    return {
        "time": list(TIMES),
        "closeTime": [time + STEP_MS for time in TIMES],
        "open": [49.8, 50.0, 50.4, 50.2, 50.8, 51.1, 51.3, 51.6],
        "high": [50.2, 50.6, 50.7, 50.9, 51.2, 51.4, 51.8, 52.0],
        "low": [49.5, 49.9, 50.0, 50.1, 50.5, 50.9, 51.1, 51.4],
        "close": [50.0, 50.4, 50.2, 50.8, 51.1, 51.3, 51.6, 51.9],
        "volume": [3.0, 4.5, 2.5, 5.0, 4.0, 3.5, 6.0, 4.25],
    }


def _feed(columns: dict, forming: dict | None = None, cap: int | None = None) -> Feed:
    """A feed as the item builders read one, never opened: columns, format, window flags and the
    forming bar. "whole" is set so a replace is a whole window (no "partial" flag)."""
    feed = Feed(None, "stream-fixtures", {}, {}, None) if cap is None else \
        Feed(None, "stream-fixtures", {}, {}, None, cap)
    feed.columns = {name: list(values) for name, values in columns.items()}
    feed.price_format = dict(PRICE_FORMAT)
    feed.has_more_before = True
    feed.has_more_after = False
    feed.limit_reached = False
    feed.forming = forming
    feed.whole.set()
    feed.ready.set()
    return feed


def _bars_at(times: list[int], *, first_open: float = 100.0) -> dict:
    """Deterministic closed bars at the given times for the phase 2A fixtures: each row a fixed step
    around the first open, high and low bounding it, volume positive. Times ascend as given."""
    columns: dict = {"time": [], "closeTime": [], "open": [], "high": [], "low": [], "close": [], "volume": []}
    for position, time in enumerate(times):
        close = round(first_open + (position % 5) * 0.25 - (position % 3) * 0.5, 2)
        opening = round(close - 0.25, 2)
        columns["time"].append(time)
        columns["closeTime"].append(time + STEP_MS)
        columns["open"].append(opening)
        columns["high"].append(round(max(opening, close) + 0.5, 2))
        columns["low"].append(round(min(opening, close) - 0.5, 2))
        columns["close"].append(close)
        columns["volume"].append(round(10.0 + position * 0.5, 2))
    return columns


def _slice_window() -> dict:
    """The twelve closed bars the two slice fixtures cut their rows from."""
    return _bars_at(SLICE_TIMES)


def _with_slice_floor(work) -> None:
    """Build an item with the slice rule's row floor lowered to this fixture's size."""
    previous = flows.SLICE_MIN_ROWS
    flows.SLICE_MIN_ROWS = SLICE_FIXTURE_MIN_ROWS
    try:
        work()
    finally:
        flows.SLICE_MIN_ROWS = previous


def _forming_bar(*, open: float, high: float, low: float, close: float, volume: float) -> dict:
    """One Market update row in Chart's wire units, as feeds.Feed.forming holds it."""
    return wire_bars.row({
        "time": FORMING_TIME * 1_000_000,
        "closeTime": (FORMING_TIME + STEP_MS) * 1_000_000,
        "open": open,
        "high": high,
        "low": low,
        "close": close,
        "volume": volume,
    })


def _flow(feed: Feed) -> ChartFlow:
    """A flow holding the feed, with its window sent: enough for the indicator/comparison builders."""
    flow = ChartFlow(None, None, None, "stream-fixtures", "chart-fixtures")
    flow.feed = feed
    flow.replaced_sent = True
    return flow


def _sent(flow: ChartFlow) -> dict:
    """The one item the flow's outbox took, as Outbox holds it."""
    assert len(flow.out.items) == 1
    return flow.out.items[0][1][0]


def bars_replace() -> dict:
    """A small closed window (the first six of eight bars) with its format and history flags."""
    return bars_item(_feed(_main_columns()), "replace", 0, 6)


def bars_append() -> dict:
    """The two newer closed bars the window gained since its replace."""
    return bars_item(_feed(_main_columns()), "append", 6)


def bars_splice() -> dict:
    """A revised tail: rows from index 4 on, with the index they replace."""
    return bars_item(_feed(_main_columns()), "splice", 4)


def bars_replace_split() -> dict:
    """One replace split by the real streams.split under a deliberately tiny frame budget."""
    item = bars_replace()
    previous = streams.FRAME_BUDGET
    streams.FRAME_BUDGET = SPLIT_FRAME_BUDGET
    try:
        pieces = streams.split(item)
    finally:
        streams.FRAME_BUDGET = previous
    if len(pieces) < 2:
        raise AssertionError(
            f"the split fixture must have more than one piece; lower SPLIT_FRAME_BUDGET "
            f"({SPLIT_FRAME_BUDGET})"
        )
    return {"frameBudget": SPLIT_FRAME_BUDGET, "pieces": pieces}


def _indicator_message(op: str, time: list[int], fast: list, slow: list) -> dict:
    message = {
        "op": op,
        "time": time,
        "values": {FAST: fast, SLOW: slow},
        "colors": {FAST: [FAST_COLOR] * len(time), SLOW: [SLOW_COLOR] * len(time)},
    }
    if op == "replace":
        # The worker sends these once, on the replace; live rows may carry meta only when a plot is new.
        message.update(meta=[dict(meta) for meta in INDICATOR_META], behindChart=False, noScale=False)
    return message


def _indicator_item(op: str, time: list[int], fast: list, slow: list) -> dict:
    feed = _feed(_main_columns())
    flow = _flow(feed)
    binding = IndicatorBinding(flow, INDICATOR_ID, {"source": "builtin", "id": "bb"}, {})
    binding.feed = feed
    flow.bindings[binding.id] = binding
    message = _indicator_message(op, time, fast, slow)
    # The engine adds barIndexOffset to every result it hands on.
    message["barIndexOffset"] = 0
    binding(message)
    return _sent(flow)


def indicator_replace() -> dict:
    """Two plots with colors over the six closed bars, plus the replace-only presentation fields."""
    return _indicator_item(
        "replace", TIMES[:6],
        [52.5, 54.0, 51.25, 58.75, 61.5, 60.25],
        [50.0, 50.75, 51.5, 52.25, 53.0, 53.75],
    )


def indicator_append() -> dict:
    """Two plots for the two bars the bars append closed."""
    return _indicator_item(
        "append", TIMES[6:],
        [59.0, 60.5],
        [54.25, 55.0],
    )


def indicator_update() -> dict:
    """Two plots for the forming bar, as the engine sends them on each tick."""
    return _indicator_item(
        "update", [FORMING_TIME],
        [62.0],
        [54.5],
    )


def _comparison_binding(main: Feed, own: Feed) -> tuple[ChartFlow, ComparisonBinding]:
    flow = _flow(main)
    binding = ComparisonBinding(flow, {"id": COMPARISON_ID, "instrument": {"instrumentId": "ETH-USDT"},
                                       "series": {"timeframe": "1m"}})
    binding.feed = own
    return flow, binding


def comparison_replace() -> dict:
    """The compared closes at the six window times, with the compared symbol's price format."""
    window = {name: values[:6] for name, values in _main_columns().items()}
    flow, binding = _comparison_binding(_feed(window), _feed(_comparison_columns()))
    binding.replace()
    return _sent(flow)


def comparison_append() -> dict:
    """The compared closes at the two bars the bars append closed (no price format on an append)."""
    flow, binding = _comparison_binding(_feed(_main_columns()), _feed(_comparison_columns()))
    binding.main_appended(6)
    return _sent(flow)


def comparison_update() -> dict:
    """The compared close at the forming bar."""
    main = _feed(_main_columns(), forming=_forming_bar(open=102.5, high=103.0, low=102.0, close=102.75, volume=6.5))
    own = _feed(_comparison_columns(), forming=_forming_bar(open=51.6, high=52.1, low=51.5, close=52.0, volume=4.5))
    flow, binding = _comparison_binding(main, own)
    binding.latest()
    return _sent(flow)


def forming_update() -> dict:
    """The forming bar itself, as ChartFlow.on_forming sends it."""
    feed = _feed(_main_columns(), forming=_forming_bar(open=102.5, high=103.0, low=102.0, close=102.75, volume=6.5))
    flow = _flow(feed)
    flow.on_forming(feed)
    return _sent(flow)


def bars_window_12() -> dict:
    """The twelve-row window the two slice fixtures cut their rows from: bars_replace's shape."""
    return bars_item(_feed(_slice_window()), "replace", 0)


def prepend_page() -> dict:
    """One older Market page (two rows) going into a six-row window: only the new older rows and
    the window's flags travel, with the price format because this step changed it."""
    older = _bars_at(PREPEND_TIMES, first_open=99.0)
    window = {name: older[name] + _main_columns()[name] for name in
              ("time", "closeTime", "open", "high", "low", "close", "volume")}
    feed = _feed(window)
    flow = _flow(feed)
    flow.sent_price_format = {"precision": 4, "minMove": 0.0001}  # the format changed in this step
    flow.on_prepended(feed, len(PREPEND_TIMES), 0)
    return _sent(flow)


def append_with_drop() -> dict:
    """Two newer bars at the resident budget: the window evicted its two oldest rows, so the append
    carries dropBefore 2 (an append with nothing evicted carries no dropBefore at all)."""
    feed = _feed({name: values[:6] for name, values in _main_columns().items()}, cap=6)
    flow = _flow(feed)
    feed.listeners.append(flow)
    feed.append_columns({name: values[6:8] for name, values in _main_columns().items()})
    return _sent(flow)


def indicator_slice() -> dict:
    """A replace covering only the middle of a twelve-bar window: the real IndicatorBinding slices
    its rows to the view (rows [1, 11) of 12), with barIndexOffset moved by the leading row it dropped."""
    feed = _feed(_slice_window())
    flow = _flow(feed)
    flow.view = {"left": SLICE_TIMES[SLICE_LEFT], "right": SLICE_TIMES[SLICE_RIGHT]}
    binding = IndicatorBinding(flow, INDICATOR_ID, {"source": "builtin", "id": "bb"}, {})
    binding.feed = feed
    flow.bindings[binding.id] = binding
    message = _indicator_message(
        "replace", list(SLICE_TIMES),
        [round(52.5 + 0.5 * index, 2) for index in range(SLICE_WINDOW)],
        [round(50.0 + 0.75 * index, 2) for index in range(SLICE_WINDOW)],
    )
    # The engine adds barIndexOffset to every result it hands on; this output starts at the window's first row.
    message["barIndexOffset"] = 0
    _with_slice_floor(lambda: binding(message))
    return _sent(flow)


def comparison_slice() -> dict:
    """A comparison replace over the same middle slice: its own time array names the bars it carries."""
    flow, binding = _comparison_binding(_feed(_slice_window()), _feed(_bars_at(SLICE_TIMES, first_open=50.0)))
    flow.view = {"left": SLICE_TIMES[SLICE_LEFT], "right": SLICE_TIMES[SLICE_RIGHT]}
    _with_slice_floor(binding.replace)
    return _sent(flow)


def build_all() -> dict[str, dict]:
    """Every fixture, in the order the README lists them: name -> the exact object stored as JSON."""
    return {
        "bars_replace.json": bars_replace(),
        "bars_append.json": bars_append(),
        "bars_splice.json": bars_splice(),
        "bars_replace_split.json": bars_replace_split(),
        "indicator_replace.json": indicator_replace(),
        "indicator_append.json": indicator_append(),
        "indicator_update.json": indicator_update(),
        "comparison_replace.json": comparison_replace(),
        "comparison_append.json": comparison_append(),
        "comparison_update.json": comparison_update(),
        "update.json": forming_update(),
        "bars_window_12.json": bars_window_12(),
        "prepend_page.json": prepend_page(),
        "append_with_drop.json": append_with_drop(),
        "indicator_slice.json": indicator_slice(),
        "comparison_slice.json": comparison_slice(),
    }


def render(item: dict) -> str:
    """The fixture file's exact text: stable key order and indentation, one trailing newline."""
    return json.dumps(item, indent=2, sort_keys=True) + "\n"


def write_all() -> list[Path]:
    FIXTURES.mkdir(parents=True, exist_ok=True)
    written = []
    for name, item in build_all().items():
        path = FIXTURES / name
        path.write_text(render(item), encoding="utf-8")
        written.append(path)
    return written


def main() -> None:
    parser = argparse.ArgumentParser(description="Build the chart stream golden fixtures.")
    parser.add_argument("--write", action="store_true", help="write the fixture files (default: list them)")
    args = parser.parse_args()
    if not args.write:
        for name in build_all():
            print(FIXTURES / name)
        print("Pass --write to regenerate the fixture files.")
        return
    for path in write_all():
        print(f"wrote {path.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
