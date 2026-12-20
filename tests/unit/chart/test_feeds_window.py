"""The resident window slides instead of stopping at a total-history limit.

History is unlimited: extend() pages back to any date (dropping the newest tail past the
budget, has_more_after), extend_forward() pages forward again until the live tail rejoins,
and while a window is anchored in history its live appends and forming bar are held.
"""
import asyncio
from types import SimpleNamespace

from modules.chart.backend.feeds import Feed
from tests.unit.chart.fake_market import BTC, market_columns, market_row


def rows(count: int = 350) -> list[dict]:
    return [{"time": index * 60_000, "open": 100.0 + index, "high": 101.0 + index,
             "low": 99.0 + index, "close": 100.5 + index, "volume": 10.0} for index in range(count)]


class StubMarket:
    """Market paging over an in-memory history, in wire_bars page shape."""

    def __init__(self, history: list[dict]):
        self.history = history

    def _page(self, selected: list[dict]) -> dict:
        return {"columns": market_columns(selected),
                "hasMoreBefore": bool(selected) and selected[0]["time"] > self.history[0]["time"],
                "gaps": [], "fill": {"state": "done", "problem": None}}

    async def older(self, instrument, series, before_ms: int, limit: int) -> dict:
        return self._page([row for row in self.history if row["time"] < before_ms][-limit:])

    async def span(self, instrument, series, start_ms: int, end_ms: int) -> dict:
        return self._page([row for row in self.history if start_ms <= row["time"] < end_ms][:10_000])


def make_feed(market: StubMarket, cap: int = 100) -> Feed:
    feed = Feed(SimpleNamespace(market=market), "s:1", BTC,
                {"seriesId": "s:1", "timeframe": "1m"}, None, cap)
    return feed


def seed(feed: Feed, selected: list[dict], *, has_more_before: bool = True) -> None:
    feed.append(market_columns(selected))
    feed.has_more_before = has_more_before


def test_extend_beyond_the_budget_slides_and_reaches_a_far_date() -> None:
    async def run() -> None:
        history = rows()
        feed = make_feed(StubMarket(history))
        seed(feed, history[250:])
        result = await feed.extend(to=history[20]["time"])
        assert result["loaded"] == 250  # one whole page back (pages overshoot the target date)
        assert result["limitReached"] is False  # the budget slides; it does not refuse
        assert result["hasMoreAfter"] is True
        assert feed.columns["time"] == [row["time"] for row in history[:100]]
        assert feed.has_more_after and not feed.has_more_before  # the page reached history's start
    asyncio.run(run())


def test_extend_forward_rejoins_the_tail_and_appends_wait_meanwhile() -> None:
    async def run() -> None:
        history = rows()
        feed = make_feed(StubMarket(history))
        seed(feed, history[250:])
        await feed.extend(to=history[20]["time"])
        anchored = list(feed.columns["time"])
        feed.append(market_columns(history[300:310]))  # live-side rows: held while anchored
        assert feed.columns["time"] == anchored
        await feed.take({"type": "update", "row": market_row(history[300])})
        assert feed.forming is None  # the live forming bar is not grafted onto history
        result = await feed.extend_forward()
        assert result["loaded"] == 250
        assert result["hasMoreAfter"] is False and feed.has_more_after is False
        assert feed.columns["time"] == [row["time"] for row in history[250:]]
        assert feed.has_more_before  # the far side dropped while sliding forward
        feed.append(market_columns([{"time": 350 * 60_000, "open": 1.0, "high": 1.0,
                                     "low": 1.0, "close": 1.0, "volume": 1.0}]))
        assert feed.columns["time"][-1] == 350 * 60_000  # appends flow again at the tail
        assert len(feed.columns["time"]) == 100
    asyncio.run(run())


def test_extend_to_the_start_of_history_reports_reached_start() -> None:
    async def run() -> None:
        history = rows()
        feed = make_feed(StubMarket(history))
        seed(feed, history[250:])
        result = await feed.extend(to=history[0]["time"] - 60_000)
        assert result["loaded"] == 250
        assert result["reachedStart"] is True
        assert feed.columns["time"] == [row["time"] for row in history[:100]]
    asyncio.run(run())


def test_append_trim_at_the_budget_is_not_a_limit() -> None:
    async def run() -> None:
        history = rows()
        feed = make_feed(StubMarket(history))
        seed(feed, history[250:], has_more_before=False)
        feed.append(market_columns([{"time": 350 * 60_000, "open": 1.0, "high": 1.0,
                                     "low": 1.0, "close": 1.0, "volume": 1.0}]))
        assert len(feed.columns["time"]) == 100
        assert feed.columns["time"][0] == history[251]["time"]
        assert feed.has_more_before and not feed.limit_reached
    asyncio.run(run())


def test_sliding_clears_the_live_forming_bar() -> None:
    async def run() -> None:
        history = rows()
        feed = make_feed(StubMarket(history))
        seed(feed, history[250:])
        feed.forming = {"time": 350 * 60_000}  # the live bar at slide time
        await feed.extend(to=history[20]["time"])
        assert feed.has_more_after
        assert feed.forming is None  # not grafted onto the historical window's end
    asyncio.run(run())


def test_extend_forward_to_a_closure_keeps_the_window_detached() -> None:
    async def run() -> None:
        all_rows = rows()[:100] + rows()[150:]  # a closure between the window end and the tail
        feed = make_feed(StubMarket(all_rows))
        seed(feed, all_rows[:100], has_more_before=False)
        feed.has_more_after = True
        result = await feed.extend_forward(to=rows()[120]["time"])  # inside the closure
        assert result["loaded"] == 0 and result["hasMoreAfter"] is True  # not falsely rejoined
        result = await feed.extend_forward()
        assert result["hasMoreAfter"] is False
        assert feed.columns["time"] == [row["time"] for row in all_rows[-100:]]
    asyncio.run(run())

def test_two_backfills_on_one_feed_read_each_page_once() -> None:
    """A chart flow's backfill and a reach-back for the same window can arrive together; the second must wait for
    the first and then find the window already there, not read the same page again and prepend it twice."""
    async def run() -> None:
        history = rows()
        market = CountingMarket(history)
        feed = make_feed(market)
        seed(feed, history[250:])
        replaced: list[str] = []

        class Listener:
            def __getattr__(self, name):  # noqa: ANN001 -- feed listeners get one method per event
                return lambda *_args: replaced.append(name) if name == "on_replaced" else None

        feed.listeners.append(Listener())
        results = await asyncio.gather(feed.backfill(to=history[20]["time"]), feed.backfill(to=history[20]["time"]))

        assert market.pages == 1  # one paging pass; the second request found the window already there
        times = feed.columns["time"]
        assert times == sorted(set(times)) == [row["time"] for row in history[:100]]  # no page prepended twice
        assert sum(result["loaded"] for result in results) == 250
        assert replaced == ["on_replaced"]  # one window for the screen, not two
    asyncio.run(run())


class CountingMarket(StubMarket):
    """The window test's Market, counting older-history pages and yielding between them."""

    def __init__(self, history: list[dict]):
        super().__init__(history)
        self.pages = 0

    async def older(self, instrument, series, before_ms: int, limit: int) -> dict:
        self.pages += 1
        await asyncio.sleep(0.01)
        return await super().older(instrument, series, before_ms, limit)
