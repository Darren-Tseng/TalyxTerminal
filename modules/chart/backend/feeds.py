"""Series windows from Market's session, shared by every chart and alert that reads them.

A feed is one Market session subscription and the window of closed bars it builds:
Market's first replace (up to 10,000 bars; or its newest page while Market fills the rest, then one
replace with the whole window), then appends, the forming bar and status, exactly as Market sends
them. Chart keeps no connection state of its own. A bar counts as realtime only
when it arrives after a ``live`` or ``delayed`` status (bars caught up before that only build
state). A chart that scrolls back gets a feed of its own whose window reaches further back
(``Backfill``); Heikin Ashi and brick chart types read a projected feed over a raw one.

Charts show Market's newest page at once. What needs the whole window (readings, alert indicators,
request.security) waits for it in one place, ``Hub.acquire(whole=True)``: the window is whole once
Market's replace no longer says filling and the feed reached back as far as it was asked to.

Listeners get ``on_replaced(feed)``, ``on_appended(feed, count)`` (raw feeds), ``on_spliced(feed,
start)`` (projected feeds), ``on_forming(feed)`` and ``on_status(feed)``. A flow that sends the
phase 2A incremental bars items also gets ``on_prepended(feed, count, drop_after)`` per older page
(it is additive: a listener without it hears the on_replaced that ends the backfill instead).
"""
from __future__ import annotations

import asyncio
import logging
from bisect import bisect_left
from operator import itemgetter

from talyx_sdk import ContractError
from talyx_sdk.i18n import t

from . import bars as wire_bars
from .bars import price_format
from .marketdata import Market, now_ms, pine_period, retry_of
from .projection import (
    CLOSE,
    CLOSE_TIME,
    HIGH,
    LOW,
    OPEN,
    SOURCE_TIME,
    TIME,
    VOLUME,
    BarProjectionError,
    CausalBarProjector,
    ProjectionSpec,
    default_box_size,
)
from .wire import DEFAULT_WINDOW, RESIDENT_BUDGET

LOG = logging.getLogger(__name__)
COLUMNS = wire_bars.FIELDS
ALL_COLUMNS = wire_bars.ALL_FIELDS
RECONNECT_DELAYS = (2.0, 5.0, 10.0, 15.0, 30.0, 60.0)
FORCE_RETRY_MIN_INTERVAL_MS = 3_000
TERMINAL_FEED_ERRORS = frozenset({"not_found", "unauthorized", "forbidden", "unsupported", "invalid_input"})
# Events only a listener that applies the change in place needs (phase 2A): one that does not
# implement them is not a broken listener, it recomputes the whole window on the on_replaced that
# follows the backfill instead.
INCREMENTAL_EVENTS = frozenset({"on_prepended"})


def empty() -> dict:
    return {name: [] for name in ALL_COLUMNS}


class Feed:
    projected = False

    def __init__(self, hub: Hub, key: str, instrument: dict, series: dict, start: int | None, cap: int = RESIDENT_BUDGET,
                 reach: int | None = None, *, end: int | None = None, skip_subscribe: bool = False):
        self.hub, self.key, self.instrument, self.series = hub, key, instrument, series
        self.start = start  # a scrolled-back window reaches back to here before it goes out
        self.reach = reach  # a request.security window reaches back to here after its bars went out
        self.end = end  # optional inclusive upper bound (ms) for bounded historical secondary feeds
        self.skip_subscribe = skip_subscribe
        self._historical = end is not None or skip_subscribe
        self.cap = cap  # the most bars it holds
        self.columns = empty()
        self.forming: dict | None = None
        self.forming_seq = 0
        self.status: dict | None = None
        self.fill_problem: dict | None = None
        self.realtime = False
        self.price_format = {"precision": 2, "minMove": 0.01}
        self.has_more_before = False
        self.has_more_after = False  # the window slid back: Market has newer bars than its end
        self.revision = 0
        self.limit_reached = False  # always false now: the budget slides, it does not refuse
        # A flow sends phase 2A's incremental items (prepend/append with drop counts) off these:
        # window_version names the current window so the on_replaced that ends a backfill is not
        # mistaken for another whole window, and appended_drop is how many oldest rows the last
        # append evicted (an append item's dropBefore).
        self.window_version = 0
        self.appended_drop = 0
        self.syminfo: dict = {}
        self.listeners: list = []
        self.users = 0
        self.ready = asyncio.Event()
        self.subscription = None
        self.task: asyncio.Task | None = None
        self.increment: str | None = None
        self.terms: asyncio.Task | None = None
        self._terms_retried = False
        self.whole = asyncio.Event()  # Market's replace no longer says "filling", and the window reached back
        self.news = asyncio.Event()  # set (and renewed) at each replace and status: ``wait_whole`` looks again
        self._closed = False
        self._ended = False
        self._last_force_retry_ms = 0
        self.refills: set[asyncio.Task] = set()  # older spans Market could not give yet, asked again at its retryAt
        # One window mutation at a time: a chart flow's backfill and a reach-back for a scrolled window can arrive
        # together, and two paging loops on the same columns would read the same page twice and prepend it twice.
        self.window_lock = asyncio.Lock()

    @property
    def raw(self) -> Feed:
        """The feed of Market's bars (a projected feed's base)."""
        return self

    async def open(self) -> None:
        """Subscribes at once; the price increment (Market's terms, maybe a source request) follows,
        and a format it changes goes out on its own (``on_format``), not with the bars again."""
        self.syminfo = await syminfo_of(self.hub.market, self.instrument, self.series)
        self.set_format(self.price_format)
        self.terms = asyncio.create_task(self.read_increment())
        if self.end is not None:
            await self.load_bounded(self.reach if self.reach is not None else self.start, self.end)
        elif not self.skip_subscribe:
            await self.subscribe()

    async def load_bounded(self, start_ms: int | None, end_ms: int) -> None:
        """Load a bounded historical slice ending at ``end_ms`` (reaching back to ``start_ms`` within
        ``cap``) via ``market.read_series`` without opening a live ``market.session``."""
        self._historical = True
        self.has_more_after = True
        self.forming = None
        collected = empty()
        before = end_ms + 1
        has_more_before = True
        while len(collected["time"]) < self.cap and has_more_before:
            if start_ms is not None and collected["time"] and collected["time"][0] <= start_ms:
                break
            limit = min(10_000, self.cap - len(collected["time"]))
            page = await self.hub.market.older(self.instrument, self.series, before, limit)
            rev = page.get("revision")
            if rev is not None:
                self.revision = max(self.revision, int(rev))
            batch = await asyncio.to_thread(wire_bars.columns, page["columns"])
            if not batch["time"]:
                has_more_before = False
                break
            for name in ALL_COLUMNS:
                collected[name][:0] = batch[name]
            before = batch["time"][0]
            has_more_before = bool(page.get("hasMoreBefore", False))
        self.columns = collected
        self.has_more_before = has_more_before
        self.limit_reached = False
        self.start = collected["time"][0] if collected["time"] else start_ms
        if collected["close"]:
            closes = collected["close"][-500:]
            self.set_format(price_format(self._effective_increment(closes), closes))
        self.ready.set()
        self.whole.set()
        self.renew()
        self.notify("on_replaced")

    def _effective_increment(self, closes) -> str | None:
        if self.increment is not None:
            return self.increment
        # Cold US/CN equity loads can arrive before Market caches a daily close for instruments_terms.
        # Split-adjusted closes carry 4 decimals even when the security trades in $0.01 / ¥0.01 ticks.
        if (self.instrument.get("assetClass") == "equity"
                and str(self.instrument.get("venueId") or "").upper() in ("US", "CN")):
            for raw in reversed(closes):
                if raw is None:
                    continue
                try:
                    val = float(raw)
                except (TypeError, ValueError):
                    continue
                if val >= 1.0:
                    return "0.01"
                break
        return None

    async def read_increment(self) -> None:
        try:
            self.increment = await self.hub.market.price_increment(self.instrument)
        except ContractError as error:  # the format read from the data stands
            LOG.warning("No price increment for %s: %s", self.key, error.message)
            return
        if self.ready.is_set():
            closes = self.columns["close"][-500:]
            changed = price_format(self._effective_increment(closes), closes)
            if changed != self.price_format:
                self.set_format(changed)
                self.notify("on_format")

    def set_format(self, value: dict) -> None:
        self.price_format = value
        self.syminfo.update(mintick=value["minMove"], pricescale=round(1 / value["minMove"]))

    async def subscribe(self) -> None:
        self._ended = False
        self.subscription = await self.hub.market.subscribe(self.instrument, self.series, DEFAULT_WINDOW)
        self.task = asyncio.create_task(self.run())

    async def _reconnect(self, problem: dict, start_attempt: int) -> tuple[bool, int, dict]:
        """Keep trying to re-subscribe an already-live feed with capped backoff until recovery, close, or terminal error."""
        attempt = start_attempt
        while not self._closed:
            delay = RECONNECT_DELAYS[min(attempt, len(RECONNECT_DELAYS) - 1)]
            attempt += 1
            await self.take({"type": "status", "state": "recovering", "problem": problem, "since": str(now_ms() * 1_000_000)})
            await asyncio.sleep(delay)
            if self._closed:
                return False, attempt, problem
            try:
                self.subscription = await self.hub.market.subscribe(self.instrument, self.series, DEFAULT_WINDOW)
                return True, attempt, problem
            except asyncio.CancelledError:
                raise
            except Exception as error:  # noqa: BLE001 -- capped transient reconnect retries
                LOG.warning("Series %s reconnect attempt %d failed: %s", self.key, attempt, error)
                code = error.code if isinstance(error, ContractError) else "unavailable"
                message = error.message if isinstance(error, ContractError) else t("That didn't go through")
                problem = {"code": code, "message": message}
                if code in TERMINAL_FEED_ERRORS:
                    return False, attempt, problem
        return False, attempt, problem

    async def run(self) -> None:
        attempt = 0
        while not self._closed:
            terminal = False
            transient_error = False
            problem: dict | None = None
            try:
                async for delivered in self.subscription:
                    attempt = 0
                    await self.take(delivered)
            except asyncio.CancelledError:
                raise
            except Exception as error:  # noqa: BLE001 -- the chart shows why the series stopped
                LOG.exception("Series %s stopped", self.key)
                code = error.code if isinstance(error, ContractError) else "unavailable"
                message = error.message if isinstance(error, ContractError) else t("That didn't go through")
                problem = {"code": code, "message": message}
                terminal = code in TERMINAL_FEED_ERRORS
                transient_error = not terminal
            if self._closed:
                break
            failed_already = self.status is not None and self.status["state"] == "failed"
            if not failed_already and problem is None:
                problem = {"code": "stream_ended", "message": t("Market data stream ended unexpectedly")}
                transient_error = True
            has_bars = bool(self.columns["time"] or self.forming is not None)
            if not failed_already and transient_error and self.ready.is_set() and has_bars and problem is not None:
                recovered, attempt, problem = await self._reconnect(problem, attempt)
                if recovered:
                    continue
                if self._closed:
                    break
            if not failed_already and problem is not None:
                await self.take({"type": "status", "state": "failed", "problem": problem, "since": str(now_ms() * 1_000_000)})
            break
        self._ended = True
        self.renew()

    async def take(self, item: dict) -> None:
        kind = item["type"]
        if kind == "replace":
            await self.replace(item["page"])
        elif kind == "append":
            self.append(item["columns"])
            if self.columns["time"] and self.fill_problem is not None:
                cleared = self.fill_problem
                self.fill_problem = None
                if self.status is not None and self.status["problem"] == cleared:
                    self.status = {**self.status, "problem": None}
                    self.notify("on_status")
        elif kind == "update":
            if self.has_more_after:
                return  # window slid into history: the live forming bar belongs to the tail it no longer holds
            self.forming = wire_bars.row(item["row"])
            self.forming_seq += 1
            if self.fill_problem is not None:
                cleared = self.fill_problem
                self.fill_problem = None
                if self.status is not None and self.status["problem"] == cleared:
                    self.status = {**self.status, "problem": None}
                    self.notify("on_status")
            self.notify("on_forming")
        else:
            problem = item["problem"]
            if problem is None and self.fill_problem is not None and not self.columns["time"] and self.forming is None:
                problem = self.fill_problem
            self.status = {"type": "status", "state": item["state"], "problem": problem,
                           "since": int(item["since"]) // 1_000_000, "delayMinutes": item.get("delayMinutes")}
            self.realtime = item["state"] in ("live", "delayed")
            self.renew()
            self.notify("on_status")

    def renew(self) -> None:
        self.news.set()
        self.news = asyncio.Event()

    async def wait_ready(self) -> bool:
        """Wait until the first replace arrives; return False if the feed failed, ended or closed first."""
        while not self.ready.is_set():
            if self._closed or (self._ended and not self._historical) or (
                self.status is not None and self.status["state"] == "failed"
            ):
                return False
            await self.news.wait()
        return True

    async def wait_whole(self, *, latest_rows: int | None = None) -> None:
        """Wait for the complete window, or enough recent closed bars for a bounded raw read."""
        while not self.whole.is_set():
            if self.status is not None and self.status["state"] == "failed":
                problem = self.status["problem"] or {}
                raise ContractError(problem.get("code", "unavailable"),
                                    problem.get("message") or t("That didn't go through"), execution="failed")
            if self._closed or (self._ended and not self._historical):
                raise ContractError("unavailable", t("That didn't go through"), execution="failed")
            if self.fill_problem is not None and not self.columns["time"]:
                raise ContractError(self.fill_problem.get("code", "unavailable"),
                                    self.fill_problem.get("message") or t("That didn't go through"), execution="failed")
            if latest_rows is not None and len(self.columns["time"]) >= latest_rows:
                return
            await self.news.wait()

    async def replace(self, page: dict) -> None:
        market = page["columns"]
        # Up to 10,000 rows of decimal text: parsed in a worker thread, not on the Host's event loop.
        columns = await asyncio.to_thread(wire_bars.columns, market)
        rev = page.get("revision")
        if rev is not None:
            self.revision = max(self.revision, int(rev))
        fill = page["fill"]
        fill_state = fill["state"]
        self.fill_problem = fill.get("problem") if fill_state == "failed" else None
        whole = fill_state not in ("filling", "failed")
        if fill_state == "filling" and not columns["time"] and not page.get("forming"):
            # Skip empty placeholder filling pages so indicators and charts don't recompute on 0 bars.
            self.whole.clear()
            self.renew()
            return
        if self.ready.is_set() and whole == self.whole.is_set() and (kept := self.extended_by(columns)) is not None:
            if self.has_more_after:
                return  # anchored in history: Market's catch-up is the tail's, re-read by extend_forward
            # Market merged a catch-up into a replace: the bars we have stand, the new ones append.
            self.append_columns({name: values[kept:] for name, values in columns.items()})
            self.forming = wire_bars.row(page["forming"]) if page["forming"] else None
            if self.forming is not None:
                self.forming_seq += 1
            self.notify("on_forming")
            return
        self.columns = columns
        self.window_version += 1
        self.forming = wire_bars.row(page["forming"]) if page["forming"] else None
        if self.forming is not None:
            self.forming_seq += 1
        self.set_format(price_format(self._effective_increment(market["close"][-500:]), market["close"][-500:]))
        if whole and self.increment is None and not self._terms_retried and (self.terms is None or self.terms.done()):
            self._terms_retried = True
            self.terms = asyncio.create_task(self.read_increment())
        self.has_more_before = page["hasMoreBefore"]
        self.has_more_after = False
        self.limit_reached = False
        if whole:
            # The older spans read again were read for the window this replace supersedes (reaching back below
            # asks again what it still lacks). What Market's own window lacks, Market asks for again and replaces.
            for task in list(self.refills):
                task.cancel()
        # A scrolled-back window reaches back to its start before it goes out; Market's newest page goes
        # out as it is.
        if whole and self.start is not None:
            await self.reach_back(self.start)
        if whole:
            self.whole.set()
        else:
            self.whole.clear()
        self.ready.set()
        self.renew()
        self.notify("on_replaced")
        if not self.columns["time"] and self.forming is None and self.fill_problem is not None:
            if self.status is None:
                self.status = {"type": "status", "state": "failed", "problem": self.fill_problem,
                               "since": now_ms(), "delayMinutes": None}
                self.notify("on_status")
            elif self.status["problem"] is None:
                self.status = {**self.status, "problem": self.fill_problem}
                self.notify("on_status")
        # A request.security window (a long chart's intrabars) goes out with what Market's window holds,
        # so the newest sessions draw at once, then once more reaching back to the chart's first bar (a
        # cold symbol's months of minutes take Market half a minute).
        if whole and self.reach is not None and await self.reach_back(self.reach):
            self.renew()
            self.notify("on_replaced")

    async def reach_back(self, to: int) -> int:
        """Older bars back to ``to``; the bars Market sent stand when it cannot give them."""
        try:
            # Newest-anchored: a scrolled-back or request.security window re-reads toward its
            # start but never past its cap from the newest side (the user's own backfill slides
            # instead, anchored at its target). The replace this runs under carries the window, so
            # its pages are not announced as prepends of their own.
            return (await self.extend(to=to, slide=False, announce=False))["loaded"]
        except ContractError as error:
            LOG.warning("Could not reach %s back to %d: %s", self.key, to, error.message)
            return 0

    def extended_by(self, new: dict) -> int | None:
        """How many leading rows of a Market replace repeat our window's last bars unchanged, when
        it only adds bars after them; None when it changes anything we have."""
        old = self.columns["time"]
        if not old or not new["time"]:
            return None
        start = bisect_left(old, new["time"][0])
        overlap = len(old) - start
        if start == len(old) or overlap > len(new["time"]):
            return None
        if any(
            (self.columns[name][start:] if name in self.columns else [None] * overlap)
            != (new[name][:overlap] if name in new else [None] * overlap)
            for name in ALL_COLUMNS
        ):
            return None
        return overlap

    def append(self, market: dict) -> None:
        self.append_columns(wire_bars.columns(market))

    def append_columns(self, added: dict) -> None:
        if self.has_more_after:
            return  # anchored in history: live appends wait until extend_forward rejoins the tail
        prev_len = len(self.columns["time"])
        last = self.columns["time"][-1] if prev_len else -1
        keep = [index for index, time in enumerate(added["time"]) if time > last]
        if keep:
            n_keep = len(keep)
            first_idx = keep[0]
            for name in ALL_COLUMNS:
                col = self.columns.setdefault(name, [None] * prev_len)
                src = added.get(name)
                if src is None:
                    if n_keep == 1:
                        col.append(None)
                    else:
                        col.extend([None] * n_keep)
                elif n_keep == 1:
                    col.append(src[first_idx])
                else:
                    col.extend(src[index] for index in keep)
        if self.forming is not None and self.columns["time"] and self.forming["time"] <= self.columns["time"][-1]:
            self.forming = None
        if keep:
            drop = len(self.columns["time"]) - self.cap
            if drop > 0:
                for name in ALL_COLUMNS:
                    if name in self.columns:
                        del self.columns[name][:drop]
                self.has_more_before = True  # oldest dropped: still reachable by extending back
                if self.start is not None and self.columns["time"]:
                    self.start = self.columns["time"][0]
            self.window_version += 1
            self.appended_drop = max(0, drop)
            self.notify("on_appended", min(len(keep), len(self.columns["time"])))

    async def extend(self, *, to: int | None = None, bars: int | None = None, slide: bool = True,
                     announce: bool = True) -> dict:
        """Older bars from Market until the window starts at or before ``to`` or grew by ``bars``,
        or Market has nothing older. There is no total limit: past the resident budget the window
        slides — the newest tail is dropped (``has_more_after``) and can be fetched forward again
        with ``extend_forward``. Pages are 10,000 bars; prepending is a C-speed memmove bounded by
        the budget, so reaching a far date costs one pass over the fetched pages. ``announce``: tell
        listeners each page as a prepend item (a reach-back inside Market's own replace is not
        announced: that replace carries the whole window)."""
        async with self.window_lock:
            return await self._extend(to=to, bars=bars, slide=slide, announce=announce)

    async def _extend(self, *, to: int | None, bars: int | None, slide: bool, announce: bool = True) -> dict:
        loaded = 0
        while self.columns["time"] and self.has_more_before:
            if to is not None and self.columns["time"][0] <= to or bars is not None and loaded >= bars:
                break
            if not slide and len(self.columns["time"]) >= self.cap:
                break  # newest-anchored reach (below): the cap is a stop, not a slide
            limit = 10_000
            if bars is not None:
                limit = min(limit, bars - loaded)
            if not slide:
                limit = min(limit, self.cap - len(self.columns["time"]))
            first = self.columns["time"][0]
            page = await self.hub.market.older(self.instrument, self.series, first, limit)
            rev = page.get("revision")
            if rev is not None:
                self.revision = max(self.revision, int(rev))
            older = await asyncio.to_thread(wire_bars.columns, page["columns"])
            if not self.columns["time"] or self.columns["time"][0] != first:
                continue  # a replace (Market's whole window) or another reach came meanwhile: ask from its first bar
            self.refill_later(page, older["time"][0] if older["time"] else None, first)
            if not older["time"]:
                self.has_more_before = False
                break
            for name in ALL_COLUMNS:
                self.columns[name][:0] = older[name]
            loaded += len(older["time"])
            self.has_more_before = page["hasMoreBefore"]
            drop = len(self.columns["time"]) - self.cap
            if drop > 0 and slide:
                for name in ALL_COLUMNS:
                    del self.columns[name][self.cap:]
                self.has_more_after = True  # newest dropped: reachable again by extend_forward
                self.forming = None  # the live forming bar belongs to the dropped tail, not this window
            self.window_version += 1
            # One page, one prepend item (protocol 8.1): the rows just read and the newest rows the
            # budget evicted in the same step. A listener that applies it in place hears it at once;
            # the on_replaced that ends the backfill tells the others to recompute.
            if announce:
                self.notify("on_prepended", len(older["time"]), drop if drop > 0 and slide else 0)
        self.limit_reached = False
        self.start = self.columns["time"][0] if self.columns["time"] else self.start
        return {"loaded": loaded, "reachedStart": not self.has_more_before,
                "limitReached": False, "hasMoreAfter": self.has_more_after}

    def _step_ms(self) -> int:
        """The timeframe step, estimated from the window's own smallest bar gap."""
        times = self.columns["time"]
        tail = times[-1001:]
        diffs = [b - a for a, b in zip(tail, tail[1:], strict=False) if b > a]
        if diffs:
            return min(diffs)
        digits = "".join(ch for ch in self.series["timeframe"] if ch.isdigit())
        count, unit = int(digits or 1), self.series["timeframe"][len(digits):]
        step = {"s": 1_000, "m": 60_000, "h": 3_600_000, "d": 86_400_000,
                "w": 604_800_000, "mo": 2_592_000_000, "y": 31_536_000_000}.get(unit)
        return count * step if step is not None else 86_400_000

    async def extend_forward(self, *, to: int | None = None, bars: int | None = None) -> dict:
        """Newer bars from Market until the window ends at or after ``to`` or grew by ``bars``,
        or Market has nothing newer (the live tail is rejoined: appends flow again). Pages are
        read forward with span(), 10,000 at a time; past the resident budget the oldest side is
        dropped instead (``has_more_before``). A page the source could only partly give schedules
        a refill at Market's retryAt, like a backward page. An empty page for a ``to`` inside a
        closure leaves ``has_more_after`` set (bars newer than ``to`` were dropped; the window
        end is where that date belongs)."""
        async with self.window_lock:
            return await self._extend_forward(to=to, bars=bars)

    async def _extend_forward(self, *, to: int | None, bars: int | None) -> dict:
        loaded = 0
        widened = 0
        while self.columns["time"] and self.has_more_after:
            if to is not None and self.columns["time"][-1] >= to or bars is not None and loaded >= bars:
                break
            last = self.columns["time"][-1]
            remaining = bars - loaded if bars is not None else 10_000
            # Estimate the time horizon of the remaining bars from the window's own step; widen
            # it when a page comes back empty (a closure longer than the estimate, or the tail).
            horizon = self._step_ms() * (remaining + 1) * (8 ** widened)
            end = last + horizon
            if to is not None:
                end = min(end, to + 1)
            page = await self.hub.market.span(self.instrument, self.series, last + 1, end)
            rev = page.get("revision")
            if rev is not None:
                self.revision = max(self.revision, int(rev))
            newer = await asyncio.to_thread(wire_bars.columns, page["columns"])
            if not self.columns["time"] or self.columns["time"][-1] != last:
                continue  # the window moved meanwhile: ask from its new end
            keep = [index for index, time in enumerate(newer["time"])
                    if time > last and (to is None or time <= to)]
            if not keep:
                if retry_of(page) is not None:
                    self.refill_later(page, last + 1, end)
                    break  # Market says when; still detached until the refill (or a later fetch) lands
                if to is None and widened < 2:
                    widened += 1
                    continue
                if to is None:
                    self.has_more_after = False  # nothing newer in a widened horizon: rejoined
                break  # to set: no bars at or before it beyond the window stands (a closure)
            widened = 0
            if bars is not None:
                keep = keep[:remaining]
            self.refill_later(page, last + 1, end)  # heal any gap Market reported in this span
            for name in ALL_COLUMNS:
                column = self.columns.setdefault(name, [None] * len(self.columns["time"]))
                column.extend(newer[name][index] if name in newer else None for index in keep)
            loaded += len(keep)
            drop = len(self.columns["time"]) - self.cap
            if drop > 0:
                for name in ALL_COLUMNS:
                    del self.columns[name][:drop]
                self.has_more_before = True
            self.window_version += 1  # the backfill's closing on_replaced must not look like the same window
        self.limit_reached = False
        self.start = self.columns["time"][0] if self.columns["time"] else self.start
        return {"loaded": loaded, "reachedStart": not self.has_more_before,
                "limitReached": False, "hasMoreAfter": self.has_more_after}

    def refill_later(self, page: dict, start: int | None, end: int) -> None:
        """A page Market could not wholly give (a span neither its files nor its API gave): at Market's retryAt,
        that span [the page's first bar or first missing bar, ``end``) is read again and what came is put in."""
        at = retry_of(page)
        starts = [start] if start is not None else []
        starts += [int(gap["start"]) // 1_000_000 for gap in page["gaps"] if gap["reason"] in ("unavailable", "not_fetched")]
        if at is None or not starts:
            return
        task = asyncio.create_task(self.refill(min(starts), end, at))
        self.refills.add(task)
        task.add_done_callback(self.refills.discard)

    async def refill(self, start: int, end: int, at: int) -> None:
        await asyncio.sleep(max(0.0, (at - now_ms()) / 1000))
        try:
            page = await self.hub.market.span(self.instrument, self.series, start, end)
        except ContractError as error:
            LOG.warning("Could not read %s again from %d to %d: %s", self.key, start, end, error.message)
            return
        found = await asyncio.to_thread(wire_bars.columns, page["columns"])
        rev = page.get("revision")
        if rev is not None:
            self.revision = max(self.revision, int(rev))
        times = self.columns["time"]
        if times and times[0] <= end:  # the window still reaches the span (Market's replace may have moved it on)
            low, high = bisect_left(times, start), bisect_left(times, end)
            rows = {times[index]: tuple(self.columns[name][index] for name in ALL_COLUMNS) for index in range(low, high)}
            rows.update((time, tuple(found[name][index] for name in ALL_COLUMNS)) for index, time in enumerate(found["time"])
                        if start <= time < end)
            if len(rows) > high - low:
                merged = [rows[time] for time in sorted(rows)]
                for position, name in enumerate(ALL_COLUMNS):
                    self.columns[name][low:high] = [row[position] for row in merged]
                drop = len(self.columns["time"]) - self.cap
                if drop > 0:
                    for name in ALL_COLUMNS:
                        del self.columns[name][self.cap:]
                    self.has_more_after = True
                    self.forming = None
                if not low:
                    self.has_more_before = page["hasMoreBefore"]
                    self.start = self.columns["time"][0]
                self.window_version += 1
                self.notify("on_replaced")
            self.refill_later(page, start, end)

    async def backfill(self, *, to: int | None = None, bars: int | None = None,
                       after: int | None = None, ahead: int | None = None) -> dict:
        result = await (self.extend_forward(to=after, bars=ahead) if after is not None or ahead is not None
                        else self.extend(to=to, bars=bars))
        if result["loaded"]:
            self.notify("on_replaced")
        return result

    async def retry(self, *, force: bool = False) -> bool:
        """Market stops a failed series; the user's retry subscribes again, as it does one whose stream ended
        or is still not live after 30 s (the chart then offers Retry: a connection through a proxy node switched away).
        When ``force`` is True (explicit Refresh), re-subscribe even in healthy/degraded states subject to a
        per-feed throttle, keeping existing bars visible until Market sends the refreshed window.
        Returns True when a new subscription was started. Historical feeds never open a live
        ``market.session``; ``force=True`` refreshes their current span."""
        now = now_ms()
        if self._historical:
            if not force or now - self._last_force_retry_ms < FORCE_RETRY_MIN_INTERVAL_MS:
                return False
            self._last_force_retry_ms = now
            return await self._refresh_historical()
        state = self.status["state"] if self.status is not None else None
        empty_problem = (not self.columns["time"] and self.forming is None
                         and (self.fill_problem is not None
                              or (self.status is not None and self.status["problem"] is not None)))
        needs_retry = (
            self._ended or state == "failed" or empty_problem
            or (state in ("connecting", "recovering") and self.status is not None and now - self.status["since"] >= 30_000)
        )
        if not needs_retry:
            if not force or now - self._last_force_retry_ms < FORCE_RETRY_MIN_INTERVAL_MS:
                return False
        if force:
            self._last_force_retry_ms = now
        await self.close_subscription()
        self.status = None
        self.fill_problem = None
        if not self.columns["time"] and self.forming is None:
            self.ready.clear()
            self.whole.clear()
        await self.subscribe()
        return True

    async def _refresh_historical(self) -> bool:
        """Re-read the active historical window without subscribing to live ``market.session``."""
        if not self.columns["time"]:
            return False
        first, last = self.columns["time"][0], self.columns["time"][-1]
        await self.load_bounded(first, last)
        return True

    def notify(self, event: str, *args) -> None:
        for listener in list(self.listeners):
            if event in INCREMENTAL_EVENTS and not hasattr(listener, event):
                continue  # additive event: this listener recomputes on the on_replaced after the backfill
            try:
                getattr(listener, event)(self, *args)
            except Exception:  # noqa: BLE001 -- isolate a failing listener from the shared feed and other consumers
                LOG.exception("Feed %s listener %s failed on %s", self.key, type(listener).__name__, event)

    async def close_subscription(self) -> None:
        task, self.task = self.task, None
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        sub, self.subscription = self.subscription, None
        if sub is not None:
            await sub.close()

    async def close(self) -> None:
        self._closed = True
        self.renew()
        pending = []
        if self.terms is not None and not self.terms.done():
            self.terms.cancel()
            pending.append(self.terms)
        for task in list(self.refills):
            if not task.done():
                task.cancel()
                pending.append(task)
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        await self.close_subscription()


class ProjectedFeed:
    """Heikin Ashi or brick bars over a raw feed (``projection.py``). Every change is a splice:
    bars from ``start`` on are replaced. Pine reads the confirmed bars: on brick types the last
    confirmed brick is still growing, so it runs as the forming bar."""
    projected = True
    forming = None  # the forming raw bar is part of the projected bars

    def __init__(self, hub: Hub | None, key: str, base: Feed, kind: str, projection: dict):
        self.hub, self.key, self.base, self.kind = hub, key, base, kind
        self.projection_cfg = dict(projection)
        self.auto_box = (
            projection["boxSize"] is None
            and (kind in ("renko", "kagi", "point_figure") or kind == "range" and projection["rangeTicks"] is None)
        )
        self.listeners: list = []
        self.users = 0
        self.columns = empty()
        self.columns["sourceTime"] = []
        self.confirmed = 0
        self.spec: ProjectionSpec | None = None
        self.projector: CausalBarProjector | None = None
        self.error_status: dict | None = None
        self._base_first_time: int | None = None
        self.ready = asyncio.Event()
        if base.columns["close"] or not self.auto_box:
            self._init_projector(base)

    def _init_projector(self, base: Feed) -> None:
        projection = self.projection_cfg
        box_size = projection["boxSize"]
        if self.auto_box:
            if not base.columns["close"]:
                self.spec = None
                self.projector = None
                return
            box_size = default_box_size(
                self.kind, [base.columns[name] for name in COLUMNS],
                base.price_format["minMove"], projection["reversalBoxes"],
            )
        self.spec = ProjectionSpec(
            kind=self.kind, source=projection["source"], box_size=box_size,
            reversal_boxes=projection["reversalBoxes"], line_count=projection["lineCount"],
            range_ticks=projection["rangeTicks"], minimum_tick=base.price_format["minMove"],
        )
        self.projector = CausalBarProjector(self.spec)

    def _fail(self, error: Exception) -> None:
        LOG.warning("Projected feed %s failed: %s", self.key, error)
        code = "invalid_input" if isinstance(error, BarProjectionError) else "unavailable"
        self.error_status = {
            "type": "status", "state": "failed",
            "problem": {"code": code, "message": str(error)},
            "since": now_ms(), "delayMinutes": None,
        }
        self.columns = empty()
        self.columns["sourceTime"] = []
        self.confirmed = 0
        self.ready.set()
        self.notify("on_status")

    # The raw feed's state and identity.
    @property
    def raw(self) -> Feed:
        return self.base

    @property
    def instrument(self) -> dict:
        return self.base.instrument

    @property
    def series(self) -> dict:
        return self.base.series

    @property
    def syminfo(self) -> dict:
        return self.base.syminfo

    @property
    def status(self) -> dict | None:
        return self.error_status or self.base.status

    @property
    def price_format(self) -> dict:
        return self.base.price_format

    @property
    def has_more_before(self) -> bool:
        return self.base.has_more_before

    @property
    def limit_reached(self) -> bool:
        return self.base.limit_reached

    @property
    def has_more_after(self) -> bool:
        return self.base.has_more_after

    @property
    def revision(self) -> int:
        return self.base.revision

    async def open(self) -> None:
        self.base.listeners.append(self)
        if self.base.ready.is_set():
            self.on_replaced(self.base)

    async def wait_ready(self) -> bool:
        if self.ready.is_set():
            return self.error_status is None
        if not await self.base.wait_ready():
            return False
        await self.ready.wait()
        return self.error_status is None

    def on_replaced(self, base: Feed) -> None:
        self.error_status = None
        self._base_first_time = base.columns["time"][0] if base.columns["time"] else None
        try:
            if self.projector is None:
                self._init_projector(base)
            if self.projector is None:
                self.columns = empty()
                self.columns["sourceTime"] = []
                self.confirmed = 0
                self.ready.set()
                self.notify("on_replaced")
                return
            seeded = self.projector.seed([base.columns[name] for name in COLUMNS])
            self.columns = {name: seeded[index] for name, index in PROJECTED_COLUMNS.items()}
            if base.forming is not None:
                self.splice(*self.projector.update(raw_row(base.forming), False))
            self.confirmed = self.projector.confirmed
            self.ready.set()
            self.notify("on_replaced")
        except Exception as error:  # noqa: BLE001 -- isolate projection failure from shared raw feed
            self._fail(error)

    def splice(self, start: int, bars: list) -> None:
        for name, index in PROJECTED_COLUMNS.items():
            column = self.columns[name]
            del column[start:]
            column.extend(map(itemgetter(index), bars))
        self.confirmed = self.projector.confirmed

    def step(self, row: tuple, closed: bool) -> None:
        if self.error_status is not None:
            return
        if self.projector is None:
            self.on_replaced(self.base)
            return
        try:
            start, bars = self.projector.update(row, closed)
            self.splice(start, bars)
            self.notify("on_spliced", start)
        except Exception as error:  # noqa: BLE001 -- isolate projection failure from shared raw feed
            self._fail(error)

    def on_prepended(self, base: Feed, count: int, drop_after: int) -> None:
        """Older raw bars change the whole projection (a Heikin Ashi open depends on every earlier
        bar, brick types rebuild their boxes), so a projected feed never sends a prepend item: the
        on_replaced that ends the backfill recomputes the projection and the chart takes that window."""
        return

    def on_appended(self, base: Feed, count: int) -> None:
        if self.error_status is not None:
            return
        if self.projector is None:
            self.on_replaced(base)
            return
        base_first = base.columns["time"][0] if base.columns["time"] else None
        base_cap = getattr(base, "cap", RESIDENT_BUDGET)
        if (
            (self._base_first_time is not None and base_first is not None and base_first != self._base_first_time)
            or len(self.columns["time"]) + count > base_cap
        ):
            # Base feed left-trimmed at its sliding cap: re-seed projector cleanly so projected columns
            # stay bounded to the cap and splice indices remain aligned with the frontend.
            self.on_replaced(base)
            return
        columns = [base.columns[name][-count:] for name in COLUMNS]
        for row in zip(*columns, strict=True):
            self.step(row, True)
            if self.error_status is not None:
                return

    def on_forming(self, base: Feed) -> None:
        if base.forming is not None:
            self.step(raw_row(base.forming), False)

    def on_status(self, base: Feed) -> None:
        self.notify("on_status")

    def on_format(self, base: Feed) -> None:
        if self.auto_box and base.columns["close"] and (
            self.spec is None or base.price_format["minMove"] != self.spec.minimum_tick
        ):
            next_box = default_box_size(
                self.kind, [base.columns[name] for name in COLUMNS],
                base.price_format["minMove"], self.projection_cfg["reversalBoxes"],
            )
            if self.spec is not None and next_box == self.spec.box_size:
                self.notify("on_format")
                return
            self.projector = None
            self.on_replaced(base)
            return
        self.notify("on_format")

    def notify(self, event: str, *args) -> None:
        for listener in list(self.listeners):
            try:
                getattr(listener, event)(self, *args)
            except Exception:  # noqa: BLE001 -- isolate a failing listener from the shared feed and other consumers
                LOG.exception("Feed %s listener %s failed on %s", self.key, type(listener).__name__, event)

    async def retry(self, *, force: bool = False) -> bool:
        return await self.base.retry(force=force)

    async def close(self) -> None:
        self.base.listeners.remove(self)
        await self.hub.release(self.base)


# projected bar fields (projection.py) as the stream's columns
PROJECTED_COLUMNS = {"time": TIME, "closeTime": CLOSE_TIME, "open": OPEN, "high": HIGH, "low": LOW, "close": CLOSE,
                     "volume": VOLUME, "sourceTime": SOURCE_TIME}


def raw_row(bar: dict) -> tuple:
    return tuple(bar[name] for name in COLUMNS)


async def syminfo_of(market: Market, instrument: dict, series: dict) -> dict:
    """Pine's syminfo of a series, preserving lossless canonical symbol identity for derivatives
    so scripts write ``request.security(syminfo.tickerid, ...)`` without losing contract type."""
    return {"prefix": instrument["venueId"].upper(),
            "description": instrument.get("name") or instrument["displaySymbol"],
            "ticker": instrument.get("symbol") or instrument["displaySymbol"],
            "currency": instrument.get("quote") or instrument.get("currency") or "",
            "basecurrency": instrument.get("base") or "", "period": pine_period(series["timeframe"]),
            "type": instrument["assetClass"], "timezone": await market.timezone(instrument["calendarId"])}


class Hub:
    def __init__(self, market: Market):
        self.market = market
        self.feeds: dict[str, Feed | ProjectedFeed] = {}
        self.locks: dict[str, asyncio.Lock] = {}

    async def acquire(self, instrument: dict, series: dict, *, window_of: str | None = None, start: int | None = None,
                      end: int | None = None, cap: int = RESIDENT_BUDGET, chart_type: str = "candles",
                      projection: dict | None = None, whole: bool = False, latest_rows: int | None = None,
                      skip_subscribe: bool = False) -> Feed | ProjectedFeed:
        """``window_of``: a chart's own window, reaching back as far as the standard one does when it
        starts. ``start``/``end``: a window that reaches back to ``start`` (and stops at ``end`` without
        a live session when ``end`` is set), for request.security. ``whole``: returns once the window is
        whole (raises Market's problem when it fails the series first); otherwise at once, Market's newest
        page coming first."""
        feed = await self.take(instrument, series, window_of, start, end, cap, chart_type, projection, skip_subscribe)
        if whole or latest_rows is not None:
            try:
                await feed.raw.wait_whole(latest_rows=latest_rows)
            except BaseException:
                await self.release(feed)
                raise
        return feed

    async def take(self, instrument: dict, series: dict, window_of: str | None, start: int | None,
                   end: int | None, cap: int, chart_type: str, projection: dict | None,
                   skip_subscribe: bool = False) -> Feed | ProjectedFeed:
        """The feed with one more user; one being opened when its opener is cancelled is not kept."""
        key = (
            series["seriesId"]
            + (f"@{window_of}" if window_of else "")
            + (f"@from{start}" if start is not None else "")
            + (f"@to{end}" if end is not None else "")
        )
        if chart_type in ("heikin_ashi", "renko", "kagi", "point_figure", "line_break", "range"):
            base = await self.take(instrument, series, window_of, None, end, RESIDENT_BUDGET, "candles", None, skip_subscribe)
            try:
                projected_key = f"{key}|{chart_type}|" + ",".join(f"{k}={projection[k]}" for k in sorted(projection))
                lock = self.locks.setdefault(projected_key, asyncio.Lock())
                try:
                    async with lock:
                        feed = self.feeds.get(projected_key)
                        if feed is None:
                            if not skip_subscribe and not await base.wait_ready():
                                problem = (base.status or {}).get("problem") or {}
                                raise ContractError(problem.get("code", "unavailable"),
                                                    problem.get("message") or t("That didn't go through"), execution="failed")
                            feed = self.feeds[projected_key] = ProjectedFeed(self, projected_key, base, chart_type,
                                                                             projection)
                            await feed.open()  # holds the base from now on
                            feed.users += 1
                            return feed
                        feed.users += 1
                finally:
                    if projected_key not in self.feeds and self.locks.get(projected_key) is lock and not lock.locked():
                        self.locks.pop(projected_key, None)
            except BaseException:
                await self.release(base)
                raise
            await self.release(base)  # the projected feed holds it already
            return feed
        lock = self.locks.setdefault(key, asyncio.Lock())
        try:
            async with lock:
                feed = self.feeds.get(key)
                if feed is None:
                    feed = Feed(self, key, instrument, series, None, cap, reach=start, end=end,
                                skip_subscribe=skip_subscribe)
                    if window_of:
                        standard = self.feeds.get(series["seriesId"])
                        if standard is not None and standard.ready.is_set():
                            if not skip_subscribe:
                                feed.start = standard.columns["time"][0] if standard.columns["time"] else None
                            if standard.status is not None:
                                feed.status = dict(standard.status)
                    try:
                        await feed.open()
                    except BaseException:
                        await feed.close()
                        raise
                    self.feeds[key] = feed
                feed.users += 1
                return feed
        finally:
            if key not in self.feeds and self.locks.get(key) is lock and not lock.locked():
                self.locks.pop(key, None)

    async def release(self, feed: Feed | ProjectedFeed) -> None:
        feed.users -= 1
        if feed.users == 0 and self.feeds.get(feed.key) is feed:
            del self.feeds[feed.key]
            lock = self.locks.get(feed.key)
            if lock is not None and not lock.locked():
                self.locks.pop(feed.key, None)
            await feed.close()

    async def close(self) -> None:
        for feed in list(self.feeds.values()):
            if isinstance(feed, Feed):
                await feed.close()
        self.feeds.clear()
        self.locks.clear()
