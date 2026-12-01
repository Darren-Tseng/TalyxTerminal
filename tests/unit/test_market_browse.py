"""instruments.browse: the search window's exchange groups, ranked by volume with six pairs each."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from modules.market.backend import instruments as browse_module
from modules.market.backend import models as m
from modules.market.backend import network
from modules.market.backend.common import MarketError
from modules.market.backend.instruments import Instruments


def ccxt_market(symbol: str, base: str, quote: str, *, active: bool = True, spot: bool = True) -> dict:
    return {"symbol": symbol, "id": symbol.replace("/", ""), "base": base, "quote": quote, "settle": None,
            "type": "spot" if spot else "swap", "spot": spot, "swap": not spot, "option": False,
            "contract": not spot, "linear": not spot, "inverse": False,
            "contractSize": None if spot else 1, "expiry": None, "strike": None, "optionType": None,
            "precision": {}, "limits": {}, "info": {}, "active": active}


def ticker(volume: float | None, *, last: float = 1.0, base_volume: float | None = None) -> dict:
    return {"quoteVolume": volume, "last": last, "baseVolume": base_volume}


def book(pairs: dict[str, dict]) -> dict:
    """One venue's answer: markets by symbol and a ticker for each."""
    return {"markets": {symbol: ccxt_market(symbol, *symbol.split("/")) for symbol in pairs},
            "tickers": pairs}


class TickerSource:
    """A CCXT venue that answers batch tickers; a venue's answer may be an exception."""

    id = "ccxt"

    def __init__(self, answers: dict[str, dict | BaseException]):
        self.answers = answers
        self.calls: list[tuple[str, str]] = []

    def client(self, venue: str):
        return SimpleNamespace(has={"fetchTickers": True}, fetch_tickers=object(),
                               options={"defaultType": "spot"})

    async def markets(self, venue: str) -> dict:
        self.calls.append(("markets", venue))
        return self._answer(venue)["markets"]

    async def _call(self, venue: str, function, *args):
        self.calls.append(("tickers", venue, args))
        return self._answer(venue)["tickers"]

    def _answer(self, venue: str) -> dict:
        answer = self.answers[venue]
        if isinstance(answer, BaseException):
            raise answer
        return answer


class Registry:
    def __init__(self, sources: dict[str, TickerSource]):
        self.entries = {venue: SimpleNamespace(source=source, descriptor={"supports": ["catalog"]},
                                               coverage={"rows": []}, rejected=None, failed=None)
                        for venue, source in sources.items()}

    def usable(self, entry) -> bool:
        return True

    def entry(self, venue: str):
        return self.entries[venue]


def instruments_for(sources: dict[str, TickerSource]) -> Instruments:
    return Instruments(SimpleNamespace(identity=None, registry=Registry(sources)))


def run(coro):
    return asyncio.run(coro)


@pytest.fixture(autouse=True)
def international():
    network.set_channel("international")
    yield
    network.set_channel("international")


def volumes_of(venue: dict) -> list[str]:
    return [instrument["symbol"] for instrument in venue["instruments"]]


def test_venues_are_ordered_by_btc_volume_and_hold_their_six_busiest_pairs():
    async def scenario():
        pairs = {symbol: ticker(volume) for symbol, volume in (
            ("BTC/USDT", 1000), ("ETH/USDT", 900), ("SOL/USDT", 800), ("XRP/USDT", 700),
            ("ADA/USDT", 600), ("DOGE/USDT", 500), ("LINK/USDT", 400))}
        instruments = instruments_for({
            "binance": TickerSource({"binance": book(pairs)}),
            "okx": TickerSource({"okx": book({"BTC/USDT": ticker(600)})}),
            "gate": TickerSource({"gate": book({"BTC/USDT": ticker(800)})}),
        })
        result = await instruments.browse({})
        assert [venue["venueId"] for venue in result["venues"]] == ["binance", "gate", "okx"]
        binance = result["venues"][0]
        assert binance["venueName"] == "Binance"
        assert binance["volume"] == "1000.00"
        assert binance["problem"] is None
        # Six at most, busiest first, as full instrument records the search results carry.
        assert volumes_of(binance) == ["BTC/USDT", "ETH/USDT", "SOL/USDT", "XRP/USDT", "ADA/USDT", "DOGE/USDT"]
        first = binance["instruments"][0]
        assert first["displaySymbol"] == "BTCUSDT" and first["instrumentId"].startswith("vi1_")
        assert first["venueId"] == "binance" and first["marketType"] == "spot"
        # The answer is a valid contract result.
        m.InstrumentsBrowseOutput.model_validate(result)

    run(scenario())


def test_a_venue_without_a_btc_pair_falls_back_to_its_whole_spot_volume():
    async def scenario():
        instruments = instruments_for({
            "binance": TickerSource({"binance": book({"BTC/USDT": ticker(500)})}),
            "mexc": TickerSource({"mexc": book({"ETH/USDT": ticker(700), "SOL/USDT": ticker(600)})}),
            "kraken": TickerSource({"kraken": book({"BTC/USDT": ticker(50), "BTC/EUR": ticker(2000)})}),
        })
        result = await instruments.browse({})
        # MEXC has no BTC market, so its whole spot volume (1,300) ranks it first; BTC/EUR is not a USDT/USDC/USD pair.
        assert [venue["venueId"] for venue in result["venues"]] == ["mexc", "binance", "kraken"]
        assert result["venues"][0]["volume"] == "1300.00"
        assert volumes_of(result["venues"][2]) == ["BTC/USDT"]

    run(scenario())


def test_only_tradable_spot_pairs_quoted_in_those_currencies_are_listed():
    async def scenario():
        markets = {
            "BTC/USDT": ccxt_market("BTC/USDT", "BTC", "USDT"),
            "ETH/USDT:USDT": ccxt_market("ETH/USDT:USDT", "ETH", "USDT", spot=False),
            "SOL/BTC": ccxt_market("SOL/BTC", "SOL", "BTC"),
            "ADA/USDT": ccxt_market("ADA/USDT", "ADA", "USDT", active=False),
            "XRP/USDC": ccxt_market("XRP/USDC", "XRP", "USDC"),
        }
        tickers = {"BTC/USDT": ticker(100), "ETH/USDT:USDT": ticker(5000), "SOL/BTC": ticker(4000),
                   "ADA/USDT": ticker(3000), "XRP/USDC": ticker(200)}
        instruments = instruments_for({"okx": TickerSource({"okx": {"markets": markets, "tickers": tickers}})})
        result = await instruments.browse({})
        (okx,) = result["venues"]
        assert volumes_of(okx) == ["XRP/USDC", "BTC/USDT"]  # USDC before USDT only by volume, both quotes count
        assert okx["volume"] == "100.00"  # the BTC pair, not the excluded perpetual's volume

    run(scenario())


def test_a_volume_from_base_volume_times_last_price_counts_too():
    async def scenario():
        markets = {"BTC/USDT": ccxt_market("BTC/USDT", "BTC", "USDT")}
        tickers = {"BTC/USDT": ticker(None, last=2.5, base_volume=40)}
        instruments = instruments_for({"bybit": TickerSource({"bybit": {"markets": markets, "tickers": tickers}})})
        (bybit,) = (await instruments.browse({}))["venues"]
        assert bybit["volume"] == "100.00"

    run(scenario())


def test_a_venue_that_fails_or_times_out_is_reported_last_with_no_instruments(monkeypatch):
    async def scenario():
        class SlowSource(TickerSource):
            async def markets(self, venue: str) -> dict:
                await asyncio.sleep(5)
                return {}

        monkeypatch.setattr(browse_module, "BROWSE_TIMEOUT", 0.01)
        instruments = instruments_for({
            "binance": TickerSource({"binance": book({"BTC/USDT": ticker(100)})}),
            "okx": TickerSource({"okx": MarketError("rate_limited", "Rate limited", source_id="okx")}),
            "gate": SlowSource({"gate": book({"BTC/USDT": ticker(900)})}),
        })
        result = await instruments.browse({})
        assert [venue["venueId"] for venue in result["venues"]] == ["binance", "okx", "gate"]
        okx, gate = result["venues"][1], result["venues"][2]
        for venue, code in ((okx, "rate_limited"), (gate, "source_unavailable")):
            assert venue["instruments"] == [] and venue["volume"] is None
            assert venue["problem"]["code"] == code
        m.InstrumentsBrowseOutput.model_validate(result)

    run(scenario())


def test_the_ranking_is_cached_for_a_minute_and_forgotten_on_request():
    async def scenario():
        source = TickerSource({"binance": book({"BTC/USDT": ticker(100)})})
        instruments = instruments_for({"binance": source})
        first = await instruments.browse({})
        assert first == await instruments.browse({})
        requested = [("markets", "binance"), ("tickers", "binance", (None, {}))]
        assert source.calls == requested
        instruments.browse_changed()
        await instruments.browse({})
        assert source.calls == requested * 2

    run(scenario())


def test_a_client_that_defaults_to_derivatives_is_asked_for_spot_tickers():
    class DerivativeSource(TickerSource):
        def client(self, venue: str):
            return SimpleNamespace(has={"fetchTickers": True}, fetch_tickers=object(),
                                   options={"defaultType": "swap"})

    async def scenario():
        source = DerivativeSource({"bybit": book({"BTC/USDT": ticker(100)})})
        instruments = instruments_for({"bybit": source})
        (bybit,) = (await instruments.browse({}))["venues"]
        assert bybit["instruments"][0]["symbol"] == "BTC/USDT"
        assert source.calls[-1] == ("tickers", "bybit", (None, {"type": "spot"}))

    run(scenario())


def test_venue_narrows_the_answer_and_equal_volumes_follow_the_channels_venue_order():
    async def scenario():
        answers = {"binance": book({"BTC/USDT": ticker(500)}), "okx": book({"BTC/USDT": ticker(500)})}
        instruments = instruments_for({venue: TickerSource({venue: answer}) for venue, answer in answers.items()})
        assert [venue["venueId"] for venue in (await instruments.browse({}))["venues"]] == ["binance", "okx"]
        instruments.browse_changed()
        network.set_channel("china")
        assert [venue["venueId"] for venue in (await instruments.browse({}))["venues"]] == ["okx", "binance"]
        instruments.browse_changed()
        network.set_channel("international")
        only = await instruments.browse({"venue": "okx"})
        assert [venue["venueId"] for venue in only["venues"]] == ["okx"]

    run(scenario())
