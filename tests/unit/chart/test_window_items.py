"""Phase 2A's incremental window transport: prepend/append items with drop counts, the visible
slice of indicator and comparison replaces, and the exact-value guard that slicing changes no value.

The protocol is hand-mirrored (docs/design/chart-stream-protocol.md section 8): flows.py emits it and
modules/chart/frontend/wire.ts reads it. These tests are the backend half: the item shapes and flags,
the slice rule at the window edges, one item per older page in stream order, and T5 (the sliced
emission carries exactly the values the old whole-window emission carried at the same times).
"""
import asyncio
from types import SimpleNamespace

from modules.chart.backend import flows, streams
from modules.chart.backend.feeds import Feed
from modules.chart.backend.flows import (
    ChartFlow,
    ComparisonBinding,
    IndicatorBinding,
    view_misses,
    visible_slice,
)
from tests.unit.chart.fake_market import BTC, market_columns
from tests.unit.chart.test_feeds_window import CountingMarket, StubMarket, rows

COLUMNS = ("time", "closeTime", "open", "high", "low", "close", "volume")


# ----------------------------------------------------------------------------------------------- the slice rule

def times(count: int, step: int = 60_000) -> list[int]:
    return [1_700_000_000_000 + index * step for index in range(count)]


def test_a_normal_view_sends_about_five_visible_spans_around_it() -> None:
    """A 200-bar view on a 100,000-bar window: the 2,000-row floor takes it to 2,000 rows, so a
    normal view costs about 1,000 rows per indicator instead of the whole window."""
    window = times(100_000)
    assert visible_slice(window, {"left": window[50_000], "right": window[50_199]}) == (49_100, 51_100)
    assert visible_slice(window, {"bars": 200}) == (98_000, 100_000)


def test_the_slice_is_clamped_to_either_end_of_the_window() -> None:
    """A view at the start or the end reaches the window's own edge and grows inward for the floor."""
    window = times(100_000)
    assert visible_slice(window, {"left": window[10], "right": window[209]}) == (0, 2_000)
    assert visible_slice(window, {"bars": 100}) == (98_000, 100_000)  # end edge: the floor grows inward
    small = times(5_000)
    assert visible_slice(small, {"bars": 100}) == (3_000, 5_000)


def test_a_wide_view_keeps_its_two_span_margin() -> None:
    window = times(100_000)
    assert visible_slice(window, {"left": window[90_000], "right": window[99_999]}) == (70_000, 100_000)


def test_a_window_smaller_than_the_floor_is_sent_whole() -> None:
    small = times(12)
    assert visible_slice(small, {"left": small[5], "right": small[6]}) == (0, 12)
    # The two slice fixtures lower the floor to freeze their middle slice; the real rule is the one above.
    previous = flows.SLICE_MIN_ROWS
    flows.SLICE_MIN_ROWS = 4
    try:
        assert visible_slice(small, {"left": small[5], "right": small[6]}) == (1, 11)
    finally:
        flows.SLICE_MIN_ROWS = previous


def test_a_view_before_or_after_the_window_misses_it() -> None:
    """A pan into history that is not loaded yet is not a slice of the rows the output holds: the
    replace that follows the next page carries it, so the debounced re-send stays quiet."""
    window = times(10)
    assert view_misses(window, {"left": window[0] - 120_000, "right": window[0] - 60_000}) is True
    assert view_misses(window, {"left": window[-1] + 60_000, "right": window[-1] + 120_000}) is True
    assert view_misses(window, {"left": window[3], "right": window[4]}) is False
    assert view_misses(window, {"bars": 5}) is False


def test_without_a_view_or_bars_it_is_the_whole_window() -> None:
    window = times(10)
    assert visible_slice(window, None) == (0, 10)
    assert visible_slice(window, {"rightMargin": 5}) == (0, 10)
    assert visible_slice([], {"bars": 200}) == (0, 0)


# ----------------------------------------------------------------------------------------------- feed events

def make_feed(market, cap: int = 100_000) -> Feed:
    return Feed(SimpleNamespace(market=market), "s:1", BTC, {"seriesId": "s:1", "timeframe": "1m"}, None, cap)


def seed(feed: Feed, selected: list[dict], *, has_more_before: bool = True) -> None:
    feed.append(market_columns(selected))
    feed.has_more_before = has_more_before
    feed.ready.set()
    feed.whole.set()


def window_feed(window: list[int], *, closes: list[float] | None = None) -> Feed:
    """A feed already holding this closed window, for the builders that only read its columns."""
    feed = make_feed(StubMarket([]))
    feed.columns = {name: [None] * len(window) for name in COLUMNS}
    feed.columns["time"] = list(window)
    feed.columns["closeTime"] = [time + 60_000 for time in window]
    feed.columns["close"] = list(closes) if closes is not None else [0.0] * len(window)
    feed.has_more_before = False
    feed.ready.set()
    feed.whole.set()
    return feed


def take(flow: ChartFlow) -> list[dict]:
    """The items the flow has put on its stream so far, in order."""
    items = [slot[0] for _key, slot in flow.out.items]
    flow.out.items.clear()
    flow.out.keys.clear()
    return items


def chart_flow(feed: Feed, view: dict | None = None) -> ChartFlow:
    """A flow holding the feed with its opening window already on the stream."""
    flow = ChartFlow(None, None, None, "w1", "chart-2a")
    flow.feed = feed
    if view is not None:
        flow.view = view
    feed.listeners.append(flow)
    flow.on_replaced(feed)
    assert [item["op"] for item in take(flow)] == ["replace"]
    return flow


def test_one_older_page_is_one_prepend_item_and_no_whole_window() -> None:
    """extend() pages to the target: each page the flow hears is one prepend item with the state
    after that step; the on_replaced that ends the backfill is not a second window."""
    async def run() -> None:
        history = rows(25_000)
        feed = make_feed(StubMarket(history))
        seed(feed, history[24_000:])
        flow = chart_flow(feed)
        result = await feed.backfill(to=history[100]["time"])
        assert result["loaded"] == 24_000
        items = take(flow)
        assert [item["op"] for item in items] == ["prepend"] * 3
        assert [len(item["time"]) for item in items] == [10_000, 10_000, 4_000]
        assert items[-1]["hasMoreBefore"] is False and items[-1]["hasMoreAfter"] is False
        assert all(item["dropAfter"] == 0 for item in items)
        assert all(item["replay"] is False for item in items)
        assert all("windowRows" not in item and "start" not in item and "partial" not in item for item in items)
        # Applied in stream order each page lands in front of the window: the reader ends with the whole history.
        window: list[int] = [row["time"] for row in history[24_000:]]  # the opening window it holds
        for item in items:
            window = item["time"] + window
        assert window == [row["time"] for row in history]
        assert feed.window_version == 4  # the opening append, then three prepends
    asyncio.run(run())


def test_a_prepend_past_the_budget_carries_the_newest_rows_it_evicted() -> None:
    """The sliding budget drops the newest rows while an older page goes in: dropAfter says how many."""
    async def run() -> None:
        history = rows(2_000)
        feed = make_feed(StubMarket(history), cap=100)
        seed(feed, history[100:200])
        flow = chart_flow(feed)
        await feed.backfill(to=history[20]["time"])
        items = take(flow)
        assert len(items) == 1 and items[0]["op"] == "prepend"
        assert len(items[0]["time"]) == 100 and items[0]["dropAfter"] == 100
        assert items[0]["hasMoreAfter"] is True  # the window slid back into history
        assert feed.columns["time"] == [row["time"] for row in history[:100]]
    asyncio.run(run())


def test_an_append_at_the_budget_carries_drop_before() -> None:
    """A live append evicts the oldest rows at the budget; the item says how many and stays an append."""
    async def run() -> None:
        history = rows(500)
        feed = make_feed(StubMarket(history), cap=100)
        seed(feed, history[300:400], has_more_before=False)
        flow = chart_flow(feed)
        feed.append(market_columns([{"time": 400 * 60_000, "open": 1.0, "high": 1.0,
                                     "low": 1.0, "close": 1.0, "volume": 1.0}]))
        items = take(flow)
        assert len(items) == 1 and items[0]["op"] == "append"
        assert items[0]["dropBefore"] == 1
        assert items[0]["time"] == [400 * 60_000]
        # No field when nothing was evicted: the frozen pre-2A append item keeps its field set.
        feed.cap = 1_000
        feed.append(market_columns([{"time": 401 * 60_000, "open": 1.0, "high": 1.0,
                                     "low": 1.0, "close": 1.0, "volume": 1.0}]))
        assert "dropBefore" not in take(flow)[-1]
    asyncio.run(run())


def test_two_backfills_on_one_feed_read_each_page_once_in_reading_order() -> None:
    """window_lock serialises the two reaches: each page goes out once, front to back, and the
    reader rebuilds exactly one window from the prepend items in the order they were sent."""
    async def run() -> None:
        history = rows(25_000)
        market = CountingMarket(history)
        feed = make_feed(market)
        seed(feed, history[24_000:])
        flow = chart_flow(feed)
        await asyncio.gather(feed.backfill(to=history[100]["time"]), feed.backfill(to=history[100]["time"]))
        items = take(flow)
        assert market.pages == 3
        assert [item["op"] for item in items] == ["prepend"] * 3
        window: list[int] = [row["time"] for row in history[24_000:]]  # the opening window it holds
        for item in items:
            window = item["time"] + window
        assert window == [row["time"] for row in history]
        assert sum(len(item["time"]) for item in items) == 24_000  # no page twice
    asyncio.run(run())


def test_a_prepend_is_never_split_even_over_a_bridge_frame() -> None:
    """A replace too large for one frame is split; a prepend page always goes whole (protocol 8.1)."""
    item = {"type": "bars", "op": "prepend", "replay": False, "time": list(range(30_000)),
            "closeTime": list(range(1, 30_001)), "open": [1.0] * 30_000, "high": [1.0] * 30_000,
            "low": [1.0] * 30_000, "close": [1.0] * 30_000, "volume": [1.0] * 30_000,
            "priceFormat": {"precision": 2, "minMove": 0.01}, "hasMoreBefore": True,
            "hasMoreAfter": False, "limitReached": False, "dropAfter": 0}
    assert streams.split(item) == [item]


# ----------------------------------------------------------------------------------------------- slices

def indicator_message(op: str, window: list[int], *, offset: int = 0) -> dict:
    """A deterministic output over the window: a row's value is a function of its bar time alone, so
    it cannot depend on how many rows travelled with it."""
    fast = [round(50.0 + (time // 60_000) % 97 * 0.5, 2) for time in window]
    slow = [round(40.0 + (time // 60_000) % 53 * 0.75, 2) for time in window]
    message = {"op": op, "time": list(window), "values": {"fast": fast, "slow": slow},
               "colors": {"fast": ["#2962FF"] * len(window), "slow": ["#FF6D00"] * len(window)},
               "barIndexOffset": offset}
    if op == "replace":
        message.update(meta=[{"id": "fast", "kind": "plot", "title": "Fast"}], behindChart=False, noScale=False)
    return message


def indicator_item(feed: Feed, view: dict, window: list[int], *, offset: int = 0) -> dict:
    flow = chart_flow(feed)
    flow.view = view
    binding = IndicatorBinding(flow, "bb-2", {"source": "builtin", "id": "bb"}, {})
    binding.feed = feed
    flow.bindings[binding.id] = binding
    binding(indicator_message("replace", window, offset=offset))
    return take(flow)[-1]


def test_an_indicator_replace_covers_only_its_slice_middle_and_keeps_the_presentation_fields() -> None:
    async def run() -> None:
        window = times(12)
        feed = window_feed(window)
        previous = flows.SLICE_MIN_ROWS
        flows.SLICE_MIN_ROWS = 4
        try:
            item = indicator_item(feed, {"left": window[5], "right": window[6]}, window, offset=7)
        finally:
            flows.SLICE_MIN_ROWS = previous
        assert item["time"] == window[1:11]  # a middle slice: rows absent on both sides
        assert item["barIndexOffset"] == 8  # 7 from the engine + the 1 leading row the slice dropped
        assert item["meta"] and item["behindChart"] is False and item["noScale"] is False
        assert set(item["values"]) == {"fast", "slow"}
        assert all(len(values) == 10 for values in item["values"].values())
        assert all(len(colours) == 10 for colours in item["colors"].values())
        assert "windowRows" not in item and "start" not in item  # no new alignment fields
    asyncio.run(run())


def comparison_item(feed: Feed, own: Feed, view: dict) -> dict:
    flow = chart_flow(feed)
    flow.view = view
    binding = ComparisonBinding(flow, {"id": "cmp-eth", "instrument": {"instrumentId": "ETH-USDT"},
                                       "series": {"timeframe": "1m"}})
    binding.feed = own
    binding.replace()
    return take(flow)[-1]


def test_a_comparison_replace_covers_only_its_slice() -> None:
    async def run() -> None:
        window = times(12)
        main = window_feed(window)
        own = window_feed(window, closes=[round(50.0 + index, 2) for index in range(12)])
        previous = flows.SLICE_MIN_ROWS
        flows.SLICE_MIN_ROWS = 4
        try:
            item = comparison_item(main, own, {"left": window[5], "right": window[6]})
        finally:
            flows.SLICE_MIN_ROWS = previous
        assert item["op"] == "replace" and item["time"] == window[1:11]
        assert item["value"] == [round(50.0 + index, 2) for index in range(1, 11)]
        assert item["priceFormat"] == own.price_format
        assert set(item) == {"type", "comparisonId", "op", "time", "value", "priceFormat"}
    asyncio.run(run())


class StubInstance:
    """An indicator instance whose output this test controls: a replace over the whole window."""

    def __init__(self, message: dict):
        self.message = message
        self.output = {"time": list(message["time"])}

    def replace(self) -> dict:
        return self.message


def bound_indicator(flow: ChartFlow, feed: Feed, message: dict) -> IndicatorBinding:
    binding = IndicatorBinding(flow, "bb-2", {"source": "builtin", "id": "bb"}, {})
    binding.feed = feed
    binding.instance = StubInstance(message)
    flow.bindings[binding.id] = binding
    return binding


def test_a_pan_inside_the_sent_slice_sends_nothing_and_a_far_one_resends_it() -> None:
    """The slice already on the stream covers the new view: no re-send. A pan past its edge sends
    the current output's slice around the new view again (the flow debounces the call)."""
    async def run() -> None:
        window = times(20_000)
        feed = window_feed(window)
        flow = chart_flow(feed, view={"bars": 200})
        message = indicator_message("replace", window)
        binding = bound_indicator(flow, feed, message)
        binding(message)
        first = take(flow)[-1]
        assert first["time"] == window[-2_000:]
        flow.view = {"left": window[19_500], "right": window[19_699]}
        binding.resend_slice(flow.view)  # inside the cover
        assert take(flow) == []
        flow.view = {"left": window[0] - 120_000, "right": window[0] - 60_000}  # history not fetched yet
        binding.resend_slice(flow.view)
        assert take(flow) == []
        flow.view = {"left": window[500], "right": window[699]}
        binding.resend_slice(flow.view)  # far past its old edge
        resent = take(flow)[-1]
        assert resent["op"] == "replace" and resent["time"] == window[0:2_000]
        assert resent["barIndexOffset"] == 0  # the whole output from row 0 was sent
    asyncio.run(run())


def test_a_comparison_pan_outside_its_sent_slice_resends_it() -> None:
    async def run() -> None:
        window = times(20_000)
        main = window_feed(window)
        own = window_feed(window, closes=[round(50.0 + index * 0.25, 2) for index in range(len(window))])
        flow = chart_flow(main, view={"bars": 200})
        binding = ComparisonBinding(flow, {"id": "cmp-eth", "instrument": {"instrumentId": "ETH-USDT"},
                                           "series": {"timeframe": "1m"}})
        binding.feed = own
        flow.comparisons[binding.id] = binding
        binding.replace()
        assert take(flow)[-1]["time"] == window[-2_000:]
        flow.view = {"left": window[19_500], "right": window[19_699]}
        binding.resend_slice(flow.view)
        assert take(flow) == []
        flow.view = {"left": window[500], "right": window[699]}
        binding.resend_slice(flow.view)
        assert take(flow)[-1]["time"] == window[0:2_000]
    asyncio.run(run())


def test_set_view_debounces_the_slice_re_send() -> None:
    """A moved view schedules one re-send after the debounce; the task ends without an error and
    the item covers the new view."""
    async def run() -> None:
        window = times(20_000)
        feed = window_feed(window)
        flow = chart_flow(feed, view={"bars": 200})
        message = indicator_message("replace", window)
        binding = bound_indicator(flow, feed, message)
        binding(message)
        take(flow)
        flow.set_view({"left": window[500], "right": window[699]})
        task = flow._slice_task
        assert task is not None
        await asyncio.wait_for(task, 2)
        items = take(flow)
        assert len(items) == 1 and items[0]["time"][0] <= window[500]
        assert items[0]["time"][-1] >= window[699]
    asyncio.run(run())


def test_T5_the_sliced_emission_holds_exactly_the_old_values_at_the_same_times() -> None:
    """T5: phase 2A changes transport only. The same computed output goes out whole (the old path)
    and sliced (the new one); every value and colour at the same bar time is identical."""
    async def run() -> None:
        window = times(20_000)
        whole = indicator_item(window_feed(window), {"left": window[0], "right": window[-1]}, window)
        assert whole["time"] == window  # the old full-window emission, unchanged
        sliced = indicator_item(window_feed(window), {"bars": 200}, window)
        assert sliced["time"] == window[-2_000:]  # the floor grows inward from the window's end
        by_time = dict(zip(whole["time"], zip(whole["values"]["fast"], whole["values"]["slow"], strict=True), strict=True))
        for row, time in enumerate(sliced["time"]):
            assert sliced["values"]["fast"][row] == by_time[time][0]
            assert sliced["values"]["slow"][row] == by_time[time][1]
        colours = dict(zip(whole["time"], whole["colors"]["fast"], strict=True))
        assert all(colour == colours[time] for time, colour in zip(sliced["time"], sliced["colors"]["fast"], strict=True))
        # The sliced item names the same rows: its offset moved by the leading rows it left out.
        assert sliced["barIndexOffset"] == whole["barIndexOffset"] + len(window) - len(sliced["time"])

        # The comparison's values are exact too: they are read at the item's own times.
        closes = [round(50.0 + index * 0.5, 2) for index in range(len(window))]
        comparison_whole = comparison_item(window_feed(window), window_feed(window, closes=closes),
                                           {"left": window[0], "right": window[-1]})
        comparison_sliced = comparison_item(window_feed(window), window_feed(window, closes=closes),
                                            {"bars": 200})
        assert comparison_sliced["time"] == window[-2_000:]
        whole_value = dict(zip(comparison_whole["time"], comparison_whole["value"], strict=True))
        assert all(value == whole_value[time] for time, value in
                   zip(comparison_sliced["time"], comparison_sliced["value"], strict=True))
    asyncio.run(run())
