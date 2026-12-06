"""Fugle's Taiwan stock market data (TWSE and TPEx listings, funds and indices).

The REST API under `https://api.fugle.tw/marketdata/v1.0/stock` authenticates with the
`X-API-KEY` header. Its documented answers (https://developer.fugle.tw/llms.txt, every page
there has a plain-text `.md` copy): 401 for a key it does not accept, 403 when the plan does not
include the data being asked for, 404 when the code or the dates hold no data at all (an invalid
symbol, a range with no session, or dates before the data starts), and 429 with Retry-After when the
plan's rate is exceeded. The pricing page gives the plan limits: the historical-candles endpoint is
60 requests a minute on every plan (free included) and the intraday endpoints 60 a minute on the free
plan and up to 2,000 on the paid ones; `default_rpm` stays at 60 so no plan is overrun. A rate
limit closes Market's gate for the source like any other; the gate is not written here. The error-code
table gives 403 one meaning (the plan does not include the feature) and documents no regional or legal
403, so every 403 is answered as the plan refusing that data kind.

`/historical/candles/{symbol}` takes `from`/`to` (both included, less than one year
apart) and `timeframe` 1/3/5/10/15/30/60 or D, and answers `{symbol, type, exchange, market,
timeframe, data: [{date, open, high, low, close, volume, ...}], sort}`. Daily rows stop at
2010-01-04 for listed stocks and at 2015-01-05 for indices, and are updated by 16:30 Taipei time
after the 13:30 close, so a daily bar is final three hours after its close (`publishDelay`).
Intraday history starts 2023-05-23 and labels a bar with the start of its minute; today's bars come
from `/intraday/candles/{symbol}`, which leaves out minutes without a trade and reports the
closing auction as its own 13:30 row. Intraday volume is in lots of 1,000 shares for listed stocks
and funds and in traded amount (TWD) for indices; daily volume is in shares. Indices get the same
intraday periods as stocks (the API serves their minute bars, though some compiled indices answer 404
for them, which is an empty answer here).

`/intraday/quote/{symbol}` gives the current quote (last price, change, best five bids and asks,
`lastUpdated` in nanoseconds). `/intraday/tickers` lists the day's codes per type and
market (`market=TSE` and `OTC` for listed stocks and funds, `type=INDEX` per
exchange) and carries no listing dates, so a code's period starts when Market first sees it and moves
back to the earliest bar. Codes keep their exchange suffix (2330.TW on TWSE, 8069.TWO on TPEx); the
emerging market and warrants are not served.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime

import numpy as np
from talyx_sdk.i18n import mark, t

from .. import bars, calendars
from ..common import DAY_NS, NS, MarketError, now_ns, ns_of_iso
from .base import RPM_SETTING, History, MeteredSource, coverage, empty_history, row
from .quotes import make_quote

URL = "https://api.fugle.tw/marketdata/v1.0/stock"
SCOPE = {"markets": ["TW"]}
EQUITY_SCOPE = {"markets": ["TW"], "assetClasses": ["equity", "fund"]}
INDEX_SCOPE = {"markets": ["TW"], "assetClasses": ["index"]}
CALENDAR = "XTAI"
# Fugle's intraday timeframes; 60 minutes is not declared, Market builds an hour from the 30-minute bars.
_TIMEFRAMES = {"1m": "1", "3m": "3", "5m": "5", "10m": "10", "15m": "15", "30m": "30"}
_DAILY_FROM = "2010-01-04"
_INDEX_FROM = "2015-01-05"
_INTRADAY_FROM = "2023-05-23"
# One request covers less than a year (Fugle rejects a range of a year or more) and a bounded number of rows.
_DAILY_SPAN_DAYS = 359
_INTRADAY_SPAN = 30 * DAY_NS
_DAILY_ROWS = 260
_INTRADAY_ROWS = {"1m": 8100, "3m": 2700, "5m": 1620, "10m": 810, "15m": 540, "30m": 270}
# The catalog asks each group with its market or exchange named so the answer says which it is. The OTC group
# names its exchange as well: the API answers a lone `market=OTC` against TWSE, which matches no row at all.
_TICKERS = (("EQUITY", {"market": "TSE"}, "TWSE"), ("EQUITY", {"market": "OTC", "exchange": "TPEx"}, "TPEx"),
            ("INDEX", {"exchange": "TWSE"}, "TWSE"), ("INDEX", {"exchange": "TPEx"}, "TPEx"))
_DAILY_DELAY = "PT3H"  # daily bars are published by 16:30 Taipei time, three hours after the 13:30 close


class FugleSource(MeteredSource):
    default_rpm = 60  # the historical endpoint is 60 requests a minute on every plan; the free intraday plan too
    id = "fugle"
    descriptor = {"name": "Fugle", "sourceIds": ["fugle"], "kinds": ["bars", "quotes", "listings"],
                  "assetClasses": ["equity", "fund", "index"], "credentials": "required", "paid": False,
                  "supports": ["catalog", "history"],
                  "attribution": "Market data by Fugle (Fugle market data API)",
                  "settings": [RPM_SETTING, {"name": "apiKey", "label": mark("Fugle API key"), "type": "string",
                                             "secret": True, "required": True}]}
    secret_settings = ("apiKey",)

    async def describe(self, source_id: str) -> dict:
        intraday = [(timeframe, _INTRADAY_FROM, rows) for timeframe, rows in _INTRADAY_ROWS.items()]
        return coverage([
            row(EQUITY_SCOPE, "listings"),
            row(EQUITY_SCOPE, "bars", [("1d", _DAILY_FROM, _DAILY_ROWS)], publish_delay=_DAILY_DELAY),
            row(EQUITY_SCOPE, "bars", intraday),
            row(INDEX_SCOPE, "bars", [("1d", _INDEX_FROM, _DAILY_ROWS)], publish_delay=_DAILY_DELAY),
            row(INDEX_SCOPE, "bars", intraday),
            row(SCOPE, "quotes", live="realtime"),
        ], concurrency=2, rpm=self.rpm, plan="Fugle market data")

    # ── requests ────────────────────────────────────────────────────────────

    async def _get(self, path: str, params: dict | None = None) -> dict:
        key = await self.secret(self.id, "apiKey")
        if not key:
            raise MarketError("unauthorized", t("Fugle needs an API key in its settings"), source_id=self.id)
        try:
            return await self.request(self.egress.json, URL + path, params=params or {},
                                      headers={"X-API-KEY": key}, timeout=60)
        except MarketError as exc:
            if exc.status == 403:
                # 403 is the plan, not the region: the account works, this data kind is not in its plan.
                raise MarketError("forbidden", t("Fugle's plan doesn't include this data"), source_id=self.id,
                                  status=403, details={"reason": "unsubscribed"}) from exc
            raise

    # ── the listing directory ───────────────────────────────────────────────

    async def catalog(self, source_id: str, scope: dict, environment: str, cursor: str | None):
        """The day's stocks, funds and indices; no listing dates and no delisted entries."""
        candidates = []
        for kind, params, fallback_exchange in _TICKERS:
            data = await self._get("/intraday/tickers", {"type": kind, **params})
            exchange = data.get("exchange") or fallback_exchange
            if exchange not in ("TWSE", "TPEx"):
                continue
            for item in data.get("data") or []:
                symbol, name = item.get("symbol"), item.get("name")
                if symbol:
                    candidates.append(_listing(kind, exchange, symbol, name))
        return candidates, None

    # ── bars ────────────────────────────────────────────────────────────────

    async def history(self, source_id: str, target, kind: str, timeframe: str | None, price_basis: str,
                      start: int, end: int,
                      archive: tuple[str, int] | None = None) -> History:
        if kind != "bars" or (timeframe != "1d" and timeframe not in _TIMEFRAMES):
            raise MarketError("unsupported",
                              t("Fugle gives daily and 1/3/5/10/15/30 minute bars (asked {kind} {timeframe})",
                                kind=kind, timeframe=timeframe), source_id=self.id)
        stop = min(end, now_ns())
        if stop <= start:
            return empty_history("source_has_none")
        calendar = target.instrument["calendarId"]
        code = target.code_at(start).split(".", 1)[0]
        if timeframe == "1d":
            return await self._daily(code, calendar, start, stop)
        # Intraday volume counts lots for listed stocks and funds; an index's is the traded amount already.
        lots = target.instrument["assetClass"] in ("equity", "fund")
        return await self._intraday(code, calendar, timeframe, start, stop, lots)

    async def _daily(self, code: str, calendar: str, start: int, stop: int) -> History:
        first = _day(calendar, start)
        last = _day(calendar, stop - 1)
        chunk = min(last, first + np.timedelta64(_DAILY_SPAN_DAYS, "D"))
        next_ = None
        if chunk < last:
            following = int(calendars.local_midnight(calendar, np.asarray([chunk + np.timedelta64(1, "D")]))[0])
            next_ = min(following, stop)
        rows = await self._candles(code, "D", first, chunk)
        columns = bars.window(_daily_columns(rows, calendar), start, next_ if next_ is not None else stop)
        history = History(columns, next=next_)
        if not bars.length(columns):
            history.empty_reason = "source_has_none"
        return history

    async def _intraday(self, code: str, calendar: str, timeframe: str, start: int, stop: int,
                        lots: bool) -> History:
        now = now_ns()
        session = _session(calendar, now)  # today's session, when today trades
        boundary = session[0] if session is not None else None
        if boundary is not None and start >= boundary:
            # Today's session: one answer holds every bar of the day, the forming one dropped below.
            rows = await self._today(code, timeframe)
            columns = bars.window(_intraday_columns(rows, calendar, timeframe, lots), start, stop)
            history = History(columns)
            if not bars.length(columns):
                history.empty_reason = "source_has_none"
            return history
        end = boundary if boundary is not None and boundary > start else stop
        chunk = min(stop, start + _INTRADAY_SPAN, end)
        next_ = chunk if chunk < stop else None
        first = _day(calendar, start)
        last = _day(calendar, chunk - 1)
        # Today's bars come from the intraday endpoint, never from the dated historical one.
        if last >= _day(calendar, now):
            last = _day(calendar, now) - np.timedelta64(1, "D")
        if first > last:
            return History(bars.empty(), next=next_, empty_reason="source_has_none")
        rows = await self._candles(code, _TIMEFRAMES[timeframe], first, last)
        columns = bars.window(_intraday_columns(rows, calendar, timeframe, lots), start, chunk)
        history = History(columns, next=next_)
        if not bars.length(columns):
            history.empty_reason = "source_has_none"
        return history

    async def _candles(self, code: str, timeframe: str, first: np.datetime64, last: np.datetime64) -> list[dict]:
        """One dated-candles request; a range holding no session is an empty answer, not a failure (its 404)."""
        try:
            data = await self._get(f"/historical/candles/{code}", {
                "timeframe": timeframe, "from": str(first), "to": str(last),
                "fields": "open,high,low,close,volume", "sort": "asc"})
        except MarketError as exc:
            if exc.code == "not_found":
                return []
            raise
        return data.get("data") or []

    async def _today(self, code: str, timeframe: str) -> list[dict]:
        try:
            data = await self._get(f"/intraday/candles/{code}",
                                   {"timeframe": _TIMEFRAMES[timeframe], "sort": "asc"})
        except MarketError as exc:
            if exc.code == "not_found":
                return []
            raise
        return data.get("data") or []

    # ── quotes ──────────────────────────────────────────────────────────────

    async def quotes(self, source_id: str, targets: list, basis: str) -> dict[str, dict]:
        async def one(target):
            try:
                data = await self._get(f"/intraday/quote/{target.code_at().split('.', 1)[0]}")
                return target.instrument["instrumentId"], {"quote": _quote(data)}
            except MarketError as exc:
                return target.instrument["instrumentId"], {"problem": exc.problem()}
        return dict(await asyncio.gather(*(one(target) for target in targets)))


def _listing(kind: str, exchange: str, symbol: str, name: str | None) -> dict:
    suffix = ".TW" if exchange == "TWSE" else ".TWO"
    if kind == "INDEX":
        asset, security = "index", "index"
    elif symbol.startswith("00"):  # the exchange's funds and exchange traded products
        asset, security = "fund", "etf"
    else:
        asset, security = "equity", "common_stock"
    return {"type": "listing", "market": "TW", "code": symbol + suffix, "name": name or None,
            "assetClass": asset, "securityType": security, "currency": "TWD",
            "mic": "XTAI" if suffix == ".TW" else "ROCO", "calendarId": CALENDAR}


def _day(calendar: str, moment: int) -> np.datetime64:
    """The Taipei trading date holding `moment` (a date, not an instant)."""
    return calendars.trading_day(calendar, np.asarray([moment], dtype=np.int64))[0]


def _session(calendar: str, moment: int) -> tuple[int, int] | None:
    """Open and close of the session on the local date holding `moment`; None when that day does not trade."""
    midnight = int(calendars.local_midnight(calendar, np.asarray([_day(calendar, moment)]))[0])
    opens, closes = calendars.bar_grid(calendar, "1m", midnight, midnight + DAY_NS)
    return (int(opens[0]), int(closes[-1])) if len(opens) else None


def _values(rows: list[dict], *, lots: bool) -> dict:
    volume = np.asarray([float(row.get("volume") or 0.0) for row in rows], dtype=np.float64)
    if lots:  # intraday volume counts lots of 1,000 shares for a listed stock
        volume = np.round(volume * 1000.0, 4)
    return {name: np.asarray([float(row[name]) for row in rows], dtype=np.float64)
            for name in ("open", "high", "low", "close")} | {"volume": volume}


def _daily_columns(rows: list[dict], calendar: str) -> bars.Columns:
    if not rows:
        return bars.empty()
    days = np.asarray([np.datetime64(str(row["date"])[:10], "D") for row in rows])
    opens, closes = calendars.daily_times(calendar, days)
    return bars.sort_unique({"time": opens, "close_time": closes, **_values(rows, lots=False)})


def _intraday_columns(rows: list[dict], calendar: str, timeframe: str, lots: bool) -> bars.Columns:
    if not rows:
        return bars.empty()
    rows = sorted(rows, key=lambda row: ns_of_iso(str(row["date"])))
    times = np.asarray([ns_of_iso(str(row["date"])) for row in rows], dtype=np.int64)
    grid_open, grid_close = calendars.bar_grid(calendar, timeframe, int(times[0]), int(times[-1]) + 1)
    if not len(grid_open):
        return bars.empty()
    slot = np.searchsorted(grid_open, times, side="right") - 1
    off = slot < 0
    slot = np.clip(slot, 0, len(grid_open) - 1)
    key, close = grid_open[slot], grid_close[slot]
    trading_day = calendars.trading_day(calendar, key)
    # The closing auction's row sits at the session's close, after the last bar's slot: it joins that bar.
    auction = (times >= close) & (close == calendars.session_closes(calendar, trading_day))
    off |= (key != times) & ~auction
    if off.any():
        raise MarketError("unsupported",
                          t("Fugle's {timeframe} bar at {times} is off the {calendar} bar times",
                            timeframe=timeframe, times=_iso(int(times[int(np.flatnonzero(off)[0])])),
                            calendar=CALENDAR), source_id="fugle")
    columns = bars.group({"time": key, "close_time": close, **_values(rows, lots=lots)}, key, close)
    return bars.take(columns, columns["close_time"] <= now_ns())


def _quote(data: dict) -> dict:
    # The quote reference defines lastPrice as the last traded price (trial matching included) and closePrice as
    # the closing price (the last traded price); during a session closePrice can still be the previous session's
    # close, so lastPrice answers the quote and closePrice is only its fallback before the first trade. Fugle
    # sends 0 when no price exists yet (as a best-level price of 0 is a market order), and a TWD stock never
    # trades at 0, so 0 falls back like a missing field.
    last = data.get("lastPrice")
    if not last:
        last = data.get("closePrice")
    bids, asks = data.get("bids") or [], data.get("asks") or []
    # A best level priced 0 is a market order, not a price.
    bid = (bids[0].get("price") or None) if bids else None
    ask = (asks[0].get("price") or None) if asks else None
    stamp = data.get("lastUpdated")
    return make_quote(price=last, last=last, bid=bid, ask=ask,
                      change=data.get("change"), change_percent=data.get("changePercent"),
                      basis="previous_session_close" if data.get("previousClose") is not None else None,
                      # No plan delay is documented (the pricing page lists quotas only and the intraday
                      # endpoints are described as real time), so this is not marked delayed; verify at P3.
                      as_of=None if stamp is None else int(stamp), delayed=False)


def _iso(moment: int) -> str:
    return datetime.fromtimestamp(moment // NS, UTC).isoformat()
