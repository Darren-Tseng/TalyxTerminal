"""Fugle's Taiwan stock source (WS-2): the manifest declaration, the TW listing directory and code
suffixes, daily and intraday history windowing, the key, plan and rate-limit answers, quotes and RPM."""

from __future__ import annotations

import asyncio
import json
from datetime import date
from pathlib import Path

import numpy as np
import pytest

from modules.market.backend import bars, calendars, common
from modules.market.backend.app import Market
from modules.market.backend.common import NS, MarketError, ns_of_iso
from modules.market.backend.public_data import make_series
from modules.market.backend.sources.base import Target
from modules.market.backend.sources.fugle import FugleSource
from tests.fixtures.market.replay import ReplayEgress, recorded
from vocabulary.instruments import MarketInstrument, ohlcv_series

NOW = ns_of_iso("2024-07-02T12:00:00+08:00")
TODAY = ns_of_iso("2024-07-01T10:00:30+08:00")
KEY = "fixture-key"


def run(coro):
    return asyncio.run(coro)


def local(day: str) -> int:
    """Midnight of a date on the Taiwan exchange calendar, as UTC nanoseconds."""
    return int(calendars.local_midnight("XTAI", np.asarray([np.datetime64(day, "D")]))[0])


def record(symbol: str = "2330.TW", asset: str = "equity") -> dict:
    return {"instrumentId": "vi2_" + "3" * 32, "identityVersion": 2, "venueId": "TW", "symbol": symbol,
            "displaySymbol": symbol, "marketType": "spot", "assetClass": asset, "calendarId": "XTAI",
            "adjustmentEligible": asset in ("equity", "fund")}


def target(symbol: str = "2330.TW", asset: str = "equity") -> Target:
    return Target(record(symbol, asset), [])


@pytest.fixture
def clock():
    common.set_clock(lambda: NOW)
    yield
    common.set_clock(None)


@pytest.fixture
def at_open():
    common.set_clock(lambda: TODAY)
    yield
    common.set_clock(None)


def tickers(egress: ReplayEgress) -> None:
    """Replay merges one answer per URL path, so the four ticker queries are dispatched by their parameters."""
    for item in recorded("fugle", "tickers"):
        egress.add(lambda url, params, item=item: item["url"] == url and params == item["params"], item["body"])


async def opened(tmp_path, *recordings: tuple[str, str], configure: bool = True):
    egress = ReplayEgress(*recordings)
    market = Market(None, tmp_path, egress=egress, sources=[])
    source = FugleSource(market)
    market.registry.add(source)
    await market.start(load_catalogs=False)
    if configure:
        await market.admin.configure("fugle", {"apiKey": KEY}, allow_secrets=True)
    return market, source, egress


def series(record_: dict, timeframe: str = "1d") -> dict:
    return ohlcv_series(MarketInstrument.from_wire(record_), timeframe, adjustment="raw").to_dict()


# ── declaration and registration ───────────────────────────────────────────


def test_fugle_is_registered_with_the_declaration_the_manifest_gives(tmp_path):
    async def scenario():
        market, source, _egress = await opened(tmp_path, configure=False)
        try:
            manifest = json.loads(
                (Path(__file__).parents[2] / "modules/market/talyx.module.json").read_text(encoding="utf-8"))
            entry = {item["id"]: item["descriptor"] for item in manifest["provides"]["market.data_source"]}["fugle"]
            assert entry == source.descriptor
            assert source.id == "fugle" and source.source_ids == ["fugle"]
            assert source.descriptor["credentials"] == "required" and source.descriptor["paid"] is False
            assert source.descriptor["kinds"][:1] == ["bars"] and set(source.descriptor["kinds"]) == {
                "bars", "quotes", "listings"}
            assert set(source.descriptor["assetClasses"]) == {"equity", "fund", "index"}
            assert source.descriptor["supports"] == ["catalog", "history"]
            settings = {item["name"]: item for item in source.descriptor["settings"]}
            assert settings["apiKey"]["secret"] is True and settings["apiKey"]["required"] is True
            coverage = await source.describe("fugle")
            kinds = [item["kind"] for item in coverage["rows"]]
            assert kinds.count("bars") == 4 and "quotes" in kinds and "listings" in kinds
            daily = [item for item in coverage["rows"] if item["kind"] == "bars" and
                     any(period["timeframe"] == "1d" for period in item["periods"])]
            assert len(daily) == 2  # equity/fund and index rows declare their own depths
            depths = {period["depth"] for item in daily for period in item["periods"] if period["timeframe"] == "1d"}
            assert depths == {"2010-01-04", "2015-01-05"}
            intraday = [item for item in coverage["rows"] if item["kind"] == "bars" and
                        any(period["timeframe"] == "5m" for period in item["periods"])]
            # Stocks, funds and indices all answer minute bars (a compiled index may answer 404, an empty answer).
            assert len(intraday) == 2
            assert {tuple(sorted(item["scope"]["assetClasses"])) for item in intraday} == {
                ("equity", "fund"), ("index",)}
            assert {period["depth"] for item in intraday for period in item["periods"]} == {"2023-05-23"}
            assert coverage["requestsPerMinute"] == 60 and coverage["concurrency"] == 2
        finally:
            await market.close()
    run(scenario())


def test_the_official_source_list_registers_fugle(tmp_path):
    from modules.market.backend.app import _official
    # Constructing a source keeps the market, its egress and its data folder; nothing here opens a connection.
    market = Market(None, tmp_path, egress=ReplayEgress(), sources=[])
    try:
        sources = _official(market)
        assert "fugle" in [source.id for source in sources]
        assert "fugle" in [source_id for source in sources for source_id in source.source_ids]
    finally:
        run(market.egress.close())


# ── the TW listing directory and its two-exchange code suffixes ────────────


def test_fugle_catalog_lists_twse_tpex_funds_and_indices_with_their_suffix(tmp_path):
    async def scenario():
        market, _source, egress = await opened(tmp_path)
        tickers(egress)
        try:
            await market.instruments.load("fugle", "TW", "listings")
            listed = {item["symbol"]: item for item in market.identity.catalog_page(
                "TW", kinds=("listing",), asset_classes=None, market_types=None, include_inactive=False,
                after=None, limit=1000)}
            assert set(listed) == {"2330.TW", "2412.TW", "0050.TW", "00632R.TW", "8069.TWO", "6488.TWO",
                                   "IX0001.TW", "IX0043.TWO"}
            taiwan = listed["2330.TW"]
            assert (taiwan["venueId"], taiwan["mic"], taiwan["calendarId"], taiwan["currency"]) == (
                "TW", "XTAI", "XTAI", "TWD")
            assert (taiwan["assetClass"], taiwan["securityType"]) == ("equity", "common_stock")
            assert listed["0050.TW"]["assetClass"] == "fund" and listed["0050.TW"]["securityType"] == "etf"
            assert listed["00632R.TW"]["assetClass"] == "fund"
            assert listed["8069.TWO"]["mic"] == "ROCO" and listed["6488.TWO"]["mic"] == "ROCO"
            assert listed["IX0001.TW"]["assetClass"] == "index"
            assert listed["2330.TW"]["name"] == "台積電"
            # Fugle serves no corporate actions yet: Taiwan stocks and funds stay raw and never claim to be adjusted.
            assert taiwan["adjustmentEligible"] is False and listed["0050.TW"]["adjustmentEligible"] is False
            assert listed["IX0001.TW"]["adjustmentEligible"] is False
            # A name search reaches the Taiwan listing (the index holds the exchange's own name).
            found = await market.instruments.search({"query": "台積電", "markets": ["TW"]})
            assert [item["instrument"]["symbol"] for item in found["results"]][:1] == ["2330.TW"]
            # The OTC group names its exchange too: a lone market=OTC is answered against TWSE and comes back empty.
            otc_queries = [item["params"] for item in egress.requests if item["params"].get("market") == "OTC"]
            assert otc_queries and all(item.get("exchange") == "TPEx" for item in otc_queries), otc_queries
        finally:
            await market.close()
    run(scenario())


def test_tw_codes_parse_and_resolve_to_one_instrument_per_exchange(tmp_path):
    async def scenario():
        market, _source, egress = await opened(tmp_path)
        tickers(egress)
        await market.instruments.load("fugle", "TW", "listings")
        try:
            from modules.market.backend.codes import market_codes, parse_typed
            assert parse_typed("2330.TW") == ("TW", "2330.TW")
            assert parse_typed("8069.two") == ("TW", "8069.TWO")
            assert parse_typed("TW:2330") == ("TW", "2330")
            assert market_codes("TW", "2330") == ["2330.TW", "2330.TWO"]
            assert market_codes("US", "AAPL") == ["AAPL"]
            # A bare four-digit code resolves to the current code of the exchange it picks, not to a "former code".
            bare = await market.instruments.resolve({"text": "2330"})
            assert bare["matched"] == "code" and bare["instrument"]["symbol"] == "2330.TW"
            same = (await market.instruments.resolve({"text": "2330.TW"}))["instrument"]
            for text in ("TW:2330", "2330"):
                resolved = (await market.instruments.resolve({"text": text}))["instrument"]
                assert resolved["instrumentId"] == same["instrumentId"], text
            otc = (await market.instruments.resolve({"text": "8069.TWO"}))["instrument"]
            assert otc["instrumentId"] != same["instrumentId"]
            assert (same["symbol"], same["venueId"]) == ("2330.TW", "TW")
            # The two exchanges' four-digit codes are distinct instruments, never merged into one.
            assert market.identity.survivor(same["instrumentId"]) == same["instrumentId"]
            assert market.identity.survivor(otc["instrumentId"]) == otc["instrumentId"]
            assert market.identity.find_code("TW", "2330.TW") == same["instrumentId"]
            assert market.identity.find_code("TW", "8069.TWO") == otc["instrumentId"]
        finally:
            await market.close()
    run(scenario())


def test_taiwan_prices_stay_raw_until_fugle_corporate_actions(tmp_path):
    async def scenario():
        market, _source, egress = await opened(tmp_path)
        tickers(egress)
        try:
            await market.instruments.load("fugle", "TW", "listings")
            taiwan = (await market.instruments.resolve({"text": "2330.TW"}))["instrument"]
            # No actions source exists for Taiwan: a read is raw, and asking for an adjustment is refused rather than
            # answered with prices that were never adjusted.
            assert make_series(taiwan, {}).adjustment != "split"
            with pytest.raises(MarketError, match="does not support adjustment"):
                make_series(taiwan, {"adjustment": "split"})
        finally:
            await market.close()
    run(scenario())


# ── daily history ──────────────────────────────────────────────────────────


def test_fugle_daily_reads_the_documented_days_through_the_planner(tmp_path, clock):
    async def scenario():
        market, _source, egress = await opened(tmp_path, ("fugle", "candles-2330-daily"), ("fugle", "tickers"))
        tickers(egress)
        try:
            await market.instruments.load("fugle", "TW", "listings")
            tsmc = (await market.instruments.resolve({"text": "2330.TW"}))["instrument"]
            page = await market.data.read({"instrument": tsmc, "series": series(tsmc),
                                           "start": str(local("2024-06-03")), "end": str(local("2024-06-22")),
                                           "fill": "await"})
            days = ["2024-06-03", "2024-06-04", "2024-06-05", "2024-06-06", "2024-06-07", "2024-06-11",
                    "2024-06-12", "2024-06-13", "2024-06-14", "2024-06-17", "2024-06-18", "2024-06-19",
                    "2024-06-20", "2024-06-21"]
            assert page["source"]["sourceId"] == "fugle"
            assert page["columns"]["time"] == [str(local(day)) for day in days]
            assert [round(float(value), 2) for value in page["columns"]["close"]] == \
                [round(846.0 + index * 4.0, 2) for index in range(len(days))]
            assert page["columns"]["volume"][0] == "25000000"
            assert int(page["columns"]["closeTime"][0]) == local(days[0]) + (13 * 3600 + 30 * 60) * NS
            requests = [item for item in egress.requests if "/historical/candles/2330" in item["url"]]
            assert len(requests) == 1
            sent = requests[0]["params"]
            assert (sent["timeframe"], sent["from"], sent["to"]) == ("D", "2024-06-03", "2024-06-21")
            assert sent["sort"] == "asc" and "volume" in sent["fields"]
        finally:
            await market.close()
    run(scenario())


def test_fugle_daily_pages_a_long_read_into_windows_under_a_year(tmp_path, clock):
    async def scenario():
        market, source, egress = await opened(tmp_path)
        days = [str(day) for day in calendars.exchange("XTAI").schedule.index
                if "2022-01-03" <= str(day) <= "2024-06-21"]

        def answer(_url, params):
            rows = [{"date": day, "open": 800.0, "high": 805.0, "low": 798.0, "close": 802.0, "volume": 12_000_000}
                    for day in days if params["from"] <= day <= params["to"]]
            return {"symbol": "2330", "type": "EQUITY", "exchange": "TWSE", "market": "TSE", "timeframe": "D",
                    "data": rows, "sort": "asc"}

        egress.add(lambda url, _params: "/historical/candles/2330" in url, answer)
        try:
            history = await source.history("fugle", target(), "bars", "1d", "last",
                                           local("2022-01-03"), local("2024-06-22"))
            windows = [item["params"] for item in egress.requests if "/historical/candles/2330" in item["url"]]
            assert len(windows) == 1
            assert (windows[0]["from"], windows[0]["to"]) == ("2022-01-03", "2022-12-28")
            assert history.next == local("2022-12-29")
            # Every request covers less than a year, as the API requires.
            while True:
                span = (date.fromisoformat(windows[-1]["to"]) - date.fromisoformat(windows[-1]["from"])).days
                assert 0 <= span < 365, windows[-1]
                if history.next is None:
                    break
                history = await source.history("fugle", target(), "bars", "1d", "last", history.next,
                                               local("2024-06-22"))
                windows = [item["params"] for item in egress.requests if "/historical/candles/2330" in item["url"]]
            assert len(windows) == 3
            assert not bars.inconsistent(history.columns).any()
        finally:
            await market.close()
    run(scenario())


def test_a_daily_answer_of_nothing_keeps_the_continuation_and_the_reason(tmp_path, clock):
    async def scenario():
        market, source, egress = await opened(tmp_path)
        egress.add(lambda url, _params: "/historical/candles/2330" in url, {"type": "not_found"}, status=404)
        try:
            history = await source.history("fugle", target(), "bars", "1d", "last",
                                           local("2019-01-01"), local("2021-01-01"))
            assert not len(history.columns["time"]) and history.empty_reason == "source_has_none"
            assert history.next == local("2019-12-27")
        finally:
            await market.close()
    run(scenario())


# ── intraday history ───────────────────────────────────────────────────────


def test_intraday_today_comes_from_the_intraday_endpoint_with_lots_as_shares(tmp_path, at_open):
    async def scenario():
        market, source, egress = await opened(tmp_path, ("fugle", "intraday-2412"))
        try:
            history = await source.history("fugle", target("2412.TW"), "bars", "1m", "last",
                                           local("2024-07-01") + 9 * 3600 * NS,
                                           local("2024-07-01") + (10 * 3600 + 30 * 60) * NS)
            assert egress.count("/intraday/candles/2412") == 1
            assert egress.count("/historical/candles/2412") == 0
            opens = [int(value) for value in history.columns["time"]]
            session = local("2024-07-01") + 9 * 3600 * NS
            assert opens == [session + offset * 60 * NS for offset in (0, 1, 2, 59)]
            closes = [int(value) for value in history.columns["close_time"]]
            assert closes == [value + 60 * NS for value in opens]
            # Intraday volume counts lots of 1,000 shares.
            assert [int(value) for value in history.columns["volume"]] == [820_000, 431_000, 265_000, 610_000]
            assert history.next is None
        finally:
            await market.close()
    run(scenario())


def test_intraday_before_today_reads_dated_candles_and_joins_the_closing_auction(tmp_path, clock):
    async def scenario():
        market, source, egress = await opened(tmp_path, ("fugle", "candles-2412-1m"))
        try:
            session = local("2024-06-28") + 9 * 3600 * NS
            history = await source.history("fugle", target("2412.TW"), "bars", "1m", "last", session,
                                           local("2024-06-28") + (13 * 3600 + 30 * 60) * NS)
            sent = [item["params"] for item in egress.requests if "/historical/candles/2412" in item["url"]]
            assert len(sent) == 1 and sent[0]["timeframe"] == "1"
            assert (sent[0]["from"], sent[0]["to"]) == ("2024-06-28", "2024-06-28")
            times = [int(value) for value in history.columns["time"]]
            assert times[0] == session and times[-1] == session + 269 * 60 * NS  # 13:29, the auction's slot
            assert [int(value) for value in history.columns["close_time"]][-1] == local("2024-06-28") + \
                (13 * 3600 + 30 * 60) * NS
            assert [int(value) for value in history.columns["volume"]][-1] == 4248 * 1000
            assert [round(float(value), 2) for value in history.columns["close"]][-1] == 126.5
        finally:
            await market.close()
    run(scenario())


def test_a_read_before_today_continues_into_todays_intraday_answers(tmp_path, at_open):
    async def scenario():
        market, source, egress = await opened(tmp_path, ("fugle", "candles-2412-1m"), ("fugle", "intraday-2412"))
        try:
            start = local("2024-06-28") + 9 * 3600 * NS
            stop = local("2024-07-01") + 10 * 3600 * NS
            history = await source.history("fugle", target("2412.TW"), "bars", "1m", "last", start, stop)
            assert history.next == local("2024-07-01") + 9 * 3600 * NS
            assert egress.count("/historical/candles/2412") == 1 and egress.count("/intraday/candles/2412") == 0
            older = [item["params"] for item in egress.requests if "/historical/candles/2412" in item["url"]][0]
            assert (older["from"], older["to"]) == ("2024-06-28", "2024-06-30")
            today = await source.history("fugle", target("2412.TW"), "bars", "1m", "last", history.next, stop)
            assert egress.count("/intraday/candles/2412") == 1
            assert int(today.columns["time"][0]) == history.next
        finally:
            await market.close()
    run(scenario())


def test_index_intraday_reads_minute_bars_without_lot_conversion(tmp_path, clock):
    async def scenario():
        market, _source, egress = await opened(tmp_path, ("fugle", "tickers"))
        tickers(egress)
        rows = [
            {"date": "2024-06-28T09:00:00.000+08:00", "open": 22000.0, "high": 22050.0, "low": 21950.0,
             "close": 22010.0, "volume": 1234567890},
            {"date": "2024-06-28T09:05:00.000+08:00", "open": 22010.0, "high": 22060.0, "low": 22000.0,
             "close": 22040.0, "volume": 2345678901},
            # The closing auction's own row, which joins the 13:25 bar.
            {"date": "2024-06-28T13:30:00.000+08:00", "open": 22100.0, "high": 22120.0, "low": 22090.0,
             "close": 22110.0, "volume": 9999999999},
        ]
        egress.add(lambda url, _params: "/historical/candles/IX0001" in url,
                   {"symbol": "IX0001", "type": "INDEX", "exchange": "TWSE", "market": "TSE",
                    "timeframe": "5", "data": rows, "sort": "asc"})
        try:
            await market.instruments.load("fugle", "TW", "listings")
            index = (await market.instruments.resolve({"text": "IX0001.TW"}))["instrument"]
            start = local("2024-06-28") + 9 * 3600 * NS
            close = local("2024-06-28") + (13 * 3600 + 30 * 60) * NS
            page = await market.data.read({"instrument": index, "series": series(index, "5m"),
                                           "start": str(start), "end": str(close), "fill": "await"})
            assert page["source"]["sourceId"] == "fugle"
            times = [int(value) for value in page["columns"]["time"]]
            assert times == [start, start + 5 * 60 * NS, local("2024-06-28") + (13 * 3600 + 25 * 60) * NS]
            assert int(page["columns"]["closeTime"][-1]) == close
            # An index's intraday volume is traded amount (TWD), not lots: it is not multiplied by 1,000.
            assert [float(value) for value in page["columns"]["volume"]] == [
                1234567890.0, 2345678901.0, 9999999999.0]
            assert [round(float(value), 2) for value in page["columns"]["close"]] == [22010.0, 22040.0, 22110.0]
        finally:
            await market.close()
    run(scenario())


# ── the key, failed plans and rate limits ─────────────────────────────────


def test_no_key_is_a_clear_unauthorized_and_the_key_is_never_written(tmp_path):
    async def scenario():
        market, source, _egress = await opened(tmp_path, configure=False)
        try:
            assert source.key_configured is False
            assert market.admin.row("fugle")["state"] == "not_configured"
            with pytest.raises(MarketError) as refused:
                await market.registry.call("fugle", "history", target(), "bars", "1d", "last",
                                           local("2024-06-03"), local("2024-06-22"))
            assert refused.value.code == "unauthorized"
            assert "key" in refused.value.message and KEY not in refused.value.message
            assert market.registry.entry("fugle").rejected == "unauthorized"
            assert market.registry.saved.get("fugle", {}).get("rejected") is None
        finally:
            await market.close()
    run(scenario())


def test_a_plan_refusal_is_forbidden_not_a_region_block(tmp_path, clock):
    async def scenario():
        market, _source, egress = await opened(tmp_path)
        egress.add(lambda url, _params: "/historical/candles/2330" in url, {"message": "Forbidden"}, status=403)
        try:
            # The error-code table gives 403 one meaning: the plan lacks the feature (no regional or legal 403 is
            # documented), so every 403 becomes "unsubscribed" -- confirm against a real key at P3.
            with pytest.raises(MarketError) as refused:
                await market.registry.call("fugle", "history", target(), "bars", "1d", "last",
                                           local("2024-06-03"), local("2024-06-22"))
            assert refused.value.code == "forbidden" and refused.value.status == 403
            assert refused.value.details == {"sourceId": "fugle", "status": 403, "reason": "unsubscribed"}
            assert market.registry.entry("fugle").rejected == "unsubscribed"
            assert market.admin.row("fugle")["state"] == "unsubscribed"
        finally:
            await market.close()
    run(scenario())


def test_a_rate_limit_uses_the_retry_after_and_closes_the_source_gate(tmp_path, clock):
    async def scenario():
        market, _source, egress = await opened(tmp_path)
        egress.add(lambda url, _params: "/historical/candles/2330" in url, {"message": "Rate limit"},
                   status=429, headers={"Retry-After": "60"})
        try:
            with pytest.raises(MarketError) as limited:
                await market.registry.call("fugle", "history", target(), "bars", "1d", "last",
                                           local("2024-06-03"), local("2024-06-22"))
            assert limited.value.code == "rate_limited"
            assert limited.value.retry_at == NOW + 60 * NS
            assert market.registry.entry("fugle").gate.cool_until == limited.value.retry_at
            assert market.admin.row("fugle")["state"] == "rate_limited"
        finally:
            await market.close()
    run(scenario())


def test_the_requests_per_minute_setting_bounds_the_gate(tmp_path):
    async def scenario():
        market, source, _egress = await opened(tmp_path, configure=False)
        try:
            assert FugleSource.default_rpm == 60
            assert market.admin.details("fugle")["settings"]["values"]["requestsPerMinute"] == 60
            await market.admin.configure("fugle", {"apiKey": KEY, "requestsPerMinute": 30}, allow_secrets=True)
            assert source.rpm == 30 and market.registry.entry("fugle").gate.rpm == 30
            with pytest.raises(MarketError) as invalid:
                await market.admin.configure("fugle", {"requestsPerMinute": 0}, allow_secrets=False)
            assert invalid.value.code == "invalid_input"
        finally:
            await market.close()
    run(scenario())


# ── quotes ────────────────────────────────────────────────────────────────


def test_quotes_carry_the_documented_fields(tmp_path):
    async def scenario():
        market, source, _egress = await opened(tmp_path, ("fugle", "quote-2330"))
        try:
            item = target()
            answer = await source.quotes("fugle", [item], "rolling_24h")
            quote = answer[item.instrument["instrumentId"]]["quote"]
            assert quote["price"] == "568" and quote["last"] == "568"
            assert (quote["bid"], quote["ask"]) == ("567", "568")
            assert (quote["change"], quote["changePercent"]) == ("2", "0.35")
            assert quote["changeBasis"] == "previous_session_close" and quote["delayed"] is False
            assert quote["asOf"] == "1685338200123456"
        finally:
            await market.close()
    run(scenario())


def test_the_quote_prefers_the_last_traded_price_over_a_stale_closing_price(tmp_path):
    async def scenario():
        market, source, egress = await opened(tmp_path)
        body = {"date": "2024-07-01", "type": "EQUITY", "exchange": "TWSE", "market": "TSE", "symbol": "2330",
                "previousClose": 566, "closePrice": 566, "lastPrice": 570, "change": 4, "changePercent": 0.71,
                "bids": [{"price": 569, "size": 10}], "asks": [{"price": 571, "size": 12}],
                "lastUpdated": 1719800000000000000}
        egress.add(lambda url, _params: "/intraday/quote/2330" in url, body)
        try:
            item = target()
            quote = (await source.quotes("fugle", [item], "rolling_24h"))[item.instrument["instrumentId"]]["quote"]
            # During the session closePrice can still be the previous session's close (here 566): the quote's
            # price and last are the documented last trade price, not that closing price.
            assert quote["price"] == "570" and quote["last"] == "570"
            assert quote["change"] == "4" and quote["asOf"] == "1719800000000000000"
        finally:
            await market.close()
    run(scenario())


def test_a_zero_or_missing_last_price_falls_back_to_the_closing_price(tmp_path):
    async def scenario():
        market, source, egress = await opened(tmp_path)
        try:
            item = target()
            for last_price in (0, None):
                body = {"date": "2024-07-01", "type": "EQUITY", "exchange": "TWSE", "market": "TSE",
                        "symbol": "2330", "previousClose": 565, "closePrice": 566,
                        "bids": [{"price": 0, "size": 5}], "asks": [{"price": 0, "size": 6}],
                        "lastUpdated": 1719800000000000000}
                if last_price is not None:
                    body["lastPrice"] = last_price
                egress.add(lambda url, _params: "/intraday/quote/2330" in url, body)
                quote = (await source.quotes("fugle", [item], "rolling_24h"))[item.instrument["instrumentId"]]["quote"]
                # 0 is Fugle's "no price yet" sentinel (a TWD stock never trades at 0), and a missing lastPrice
                # is the same: both answer the closing price. A 0 bid/ask stays "no level", not a price of 0.
                assert quote["price"] == "566" and quote["last"] == "566", last_price
                assert (quote["bid"], quote["ask"]) == (None, None)
        finally:
            await market.close()
    run(scenario())
