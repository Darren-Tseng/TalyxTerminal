"""instruments.browse: the search window's exchange groups, ranked by volume with six pairs and their perpetuals."""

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

def perpetual_book(bases: list[str]) -> tuple[dict, dict]:
    """A venue with a spot pair and its linear perpetual for each base."""
    markets = {f"{base}/USDT": ccxt_market(f"{base}/USDT", base, "USDT") for base in bases}
    markets |= {f"{base}/USDT:USDT": ccxt_market(f"{base}/USDT:USDT", base, "USDT", spot=False) for base in bases}
    return markets, {f"{base}/USDT": ticker(100 - index) for index, base in enumerate(bases)}


def test_the_groups_carry_the_venues_perpetuals_after_the_spot_pairs():
    async def scenario():
        markets = {
            "BTC/USDT": ccxt_market("BTC/USDT", "BTC", "USDT"),
            "ETH/USDT": ccxt_market("ETH/USDT", "ETH", "USDT"),
            "BTC/USDT:USDT": ccxt_market("BTC/USDT:USDT", "BTC", "USDT", spot=False),
            "ETH/USDT:USDT": ccxt_market("ETH/USDT:USDT", "ETH", "USDT", spot=False),
            "SOL/USDT:USDT": ccxt_market("SOL/USDT:USDT", "SOL", "USDT", spot=False),
        }
        tickers = {"BTC/USDT": ticker(1000), "ETH/USDT": ticker(900),
                   "BTC/USDT:USDT": ticker(5000), "ETH/USDT:USDT": ticker(4000), "SOL/USDT:USDT": ticker(3000)}
        instruments = instruments_for({"binance": TickerSource({"binance": {"markets": markets, "tickers": tickers}})})
        (binance,) = (await instruments.browse({}))["venues"]
        # The busiest spot pairs first, then the perpetuals of those same bases: a window with nothing typed shows
        # what can be traded, both spot and contract. A perpetual without a spot pair in the ranking is not added.
        assert [item["symbol"] for item in binance["instruments"]] == [
            "BTC/USDT", "ETH/USDT", "BTC/USDT:USDT", "ETH/USDT:USDT"]
        perps = binance["instruments"][2:]
        assert [item["marketType"] for item in perps] == ["swap", "swap"]
        assert [item["displaySymbol"] for item in perps] == ["BTCUSDT.P", "ETHUSDT.P"]
        # The venue ranks by its spot volume; contract volume is not mixed into it.
        assert binance["volume"] == "1000.00"
        m.InstrumentsBrowseOutput.model_validate({"venues": [binance]})

    run(scenario())


def test_at_most_four_perpetuals_follow_the_spot_pairs():
    async def scenario():
        markets, tickers = perpetual_book(["BTC", "ETH", "SOL", "XRP", "ADA", "DOGE"])
        instruments = instruments_for({"binance": TickerSource({"binance": {"markets": markets, "tickers": tickers}})})
        (binance,) = (await instruments.browse({}))["venues"]
        assert [item["marketType"] for item in binance["instruments"]] == ["spot"] * 6 + ["swap"] * 4

    run(scenario())


def test_a_perpetual_is_found_when_its_quote_differs_from_the_spot_pair():
    async def scenario():
        markets = {"BTC/USDT": ccxt_market("BTC/USDT", "BTC", "USDT"),
                   "BTC/USDC:USDC": ccxt_market("BTC/USDC:USDC", "BTC", "USDC", spot=False)}
        tickers = {"BTC/USDT": ticker(100)}
        instruments = instruments_for({"okx": TickerSource({"okx": {"markets": markets, "tickers": tickers}})})
        (okx,) = (await instruments.browse({}))["venues"]
        assert [item["marketType"] for item in okx["instruments"]] == ["spot", "swap"]
        assert okx["instruments"][1]["displaySymbol"] == "BTCUSDC.P"

    run(scenario())


def test_a_venue_keeps_the_group_it_had_when_it_stops_answering():
    class FlakySource(TickerSource):
        def __init__(self, answers: dict[str, dict | BaseException]):
            super().__init__(answers)
            self.asked = 0

        async def markets(self, venue: str) -> dict:
            self.asked += 1
            if self.asked > 1:
                raise MarketError("rate_limited", "Rate limited", source_id=venue)
            return await super().markets(venue)

    async def scenario():
        source = FlakySource({"okx": book({"BTC/USDT": ticker(500)})})
        instruments = instruments_for({"okx": source})
        first = await instruments.browse({})
        instruments.browse_changed()
        again = await instruments.browse({})
        # The venue answered before, so its pairs stay instead of its section emptying; the group says they are the
        # last list it gave, so an old snapshot is never passed off as this channel's answer.
        (okx,) = again["venues"]
        assert okx["volume"] == "500.00"
        assert [item["symbol"] for item in okx["instruments"]] == ["BTC/USDT"]
        assert okx["problem"] is not None and okx["problem"]["code"] == "source_unavailable"
        m.InstrumentsBrowseOutput.model_validate(again)

    run(scenario())


def test_one_venues_unexpected_failure_is_its_own_group_not_the_whole_window():
    class BrokenSource(TickerSource):
        async def markets(self, venue: str) -> dict:
            raise RuntimeError("the venue answers something CCXT cannot read")

    async def scenario():
        instruments = instruments_for({
            "binance": TickerSource({"binance": book({"BTC/USDT": ticker(900)})}),
            "okx": BrokenSource({"okx": book({"BTC/USDT": ticker(100)})}),
        })
        result = await instruments.browse({})
        assert [venue["venueId"] for venue in result["venues"]] == ["binance", "okx"]
        okx = result["venues"][1]
        assert okx["instruments"] == [] and okx["volume"] is None
        assert okx["problem"]["code"] == "source_unavailable"
        m.InstrumentsBrowseOutput.model_validate(result)

    run(scenario())


def test_venues_are_asked_in_the_channels_order_a_bounded_wave_at_a_time(monkeypatch):
    async def scenario():
        monkeypatch.setattr(browse_module, "BROWSE_CONCURRENCY", 2)
        active = [0, 0]
        started: list[str] = []

        class TrackingSource(TickerSource):
            async def markets(self, venue: str) -> dict:
                started.append(venue)
                active[0] += 1
                active[1] = max(active[1], active[0])
                try:
                    await asyncio.sleep(0)
                finally:
                    active[0] -= 1
                return await super().markets(venue)

        sources = {venue: TrackingSource({venue: book({"BTC/USDT": ticker(100)})})
                   for venue in ("binance", "okx", "gate")}
        await instruments_for(sources).browse({})
        # The channel's own venues are asked first and the queue never holds more than one wave of them.
        assert started == ["binance", "okx", "gate"]
        assert active[1] <= 2

    run(scenario())

def test_an_empty_answer_is_asked_again_and_not_kept_as_an_empty_group(monkeypatch):
    class EmptySource(TickerSource):
        def __init__(self, answers: dict[str, dict | BaseException]):
            super().__init__(answers)
            self.asked = 0

        async def markets(self, venue: str) -> dict:
            self.asked += 1
            return await super().markets(venue)

    async def scenario():
        monkeypatch.setattr(browse_module, "BROWSE_WARMING_DELAY", 0)
        source = EmptySource({"binance": {"markets": {}, "tickers": {}}})
        instruments = instruments_for({"binance": source})
        result = await instruments.browse({})
        (binance,) = result["venues"]
        # A venue whose clients were just rebuilt (a data-channel change) answers empty while it warms up: that is
        # asked again and reported, never a blank section kept for the minute.
        assert binance["instruments"] == [] and binance["volume"] is None
        assert binance["problem"]["code"] == "source_unavailable"
        assert source.asked == 2
        # A window holding that problem is not kept as the minute's ranking: reopening (or Retry) asks again.
        await instruments.browse({})
        assert source.asked == 4

    run(scenario())


def test_a_venue_that_answers_empty_after_answering_keeps_its_group(monkeypatch):
    class DrainingSource(TickerSource):
        def __init__(self, answers: dict[str, dict | BaseException]):
            super().__init__(answers)
            self.asked = 0

        async def markets(self, venue: str) -> dict:
            self.asked += 1
            return await super().markets(venue) if self.asked == 1 else {}

        async def _call(self, venue: str, function, *args):
            return await super()._call(venue, function, *args) if self.asked == 1 else {}

    async def scenario():
        monkeypatch.setattr(browse_module, "BROWSE_WARMING_DELAY", 0)
        source = DrainingSource({"okx": book({"BTC/USDT": ticker(700)})})
        instruments = instruments_for({"okx": source})
        first = await instruments.browse({})
        instruments.browse_changed()
        # The same fallback covers a venue that answers empty after a channel change instead of a failure: its pairs
        # stay, marked as the last list that answered.
        again = await instruments.browse({})
        (okx,) = again["venues"]
        assert [item["symbol"] for item in okx["instruments"]] == [item["symbol"] for item in first["venues"][0]["instruments"]]
        assert okx["problem"] is not None and okx["problem"]["code"] == "source_unavailable"
        m.InstrumentsBrowseOutput.model_validate(again)

    run(scenario())
