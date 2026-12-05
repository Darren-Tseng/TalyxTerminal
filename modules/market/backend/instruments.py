"""instruments.search / resolve / get / catalog, and loading directories into the identity table."""

from __future__ import annotations

import asyncio
import base64
import contextlib
import json
import math
import time
from weakref import WeakValueDictionary

from talyx_sdk.i18n import t

from vocabulary.instruments import MarketInstrument

from . import network
from .codes import MARKET_CALENDARS, fx_canonical, market_codes, parse_typed
from .common import MarketError, now_ns
from .display import place_name, presented
from .routing import in_worker

DISCOVERY_MEMORY = 600.0
CATALOG_REFRESH_NS = 24 * 3600 * 10**9
# The search window's exchange groups: a batch ticker request per venue, a venue that takes longer is reported as
# unreachable, and the ranking is kept for a minute (it is a snapshot, not a live quote). Ten seconds leaves room for a
# venue whose market list still has to load; a group that answered before keeps its instruments when a later request
# fails, so only a venue that never answered is shown as a problem.
BROWSE_SECONDS = 60.0
BROWSE_TIMEOUT = 10.0
BROWSE_INSTRUMENTS = 6
# Perpetuals carried after the spot pairs: the same venue's perpetual for each of the busiest spot bases, so the
# window's groups have contracts to open too.
BROWSE_PERPETUALS = 4
# Venues asked in one wave. Every request joins the platform's exchange queue, so a bounded wave keeps the channel's
# busiest venues (asked first) from waiting behind every other venue's request.
BROWSE_CONCURRENCY = 6
# A venue's clients are rebuilt when the data channel changes, so its first answer after the switch can be empty
# while it warms up: it is asked once more after this pause. A window that still holds a blank, failed or stale group
# is not cached as the minute's ranking, so reopening or Retry asks again as the venue recovers.
BROWSE_WARMING_DELAY = 0.5
# How long the head start may wait for one venue's market list before leaving it to the window itself.
BROWSE_WARM_SECONDS = 60.0
# How long a venue's last good group may stand in for one it cannot answer now (10 minutes).
BROWSE_LAST_SECONDS = 600.0
# Quotes a pair's 24-hour quote volume can be compared in; other quotes value the base differently.
BROWSE_QUOTES = ("USDT", "USDC", "USD")


def quote_volume(ticker) -> float | None:
    """One ticker's 24-hour quote volume, from the venue's value or from base volume times last price."""
    if not isinstance(ticker, dict):
        return None
    value = ticker.get("quoteVolume")
    if value is None:
        base, last = ticker.get("baseVolume"), ticker.get("last")
        if base is None or last is None:
            return None
        value = base * last
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def volume_text(value: float) -> str:
    """A 24-hour quote volume as the contract's Decimal (no exponent, no binary float noise)."""
    return f"{value:.2f}"


def _cursor(value: dict) -> str:
    return base64.urlsafe_b64encode(json.dumps(value).encode()).decode()


def _uncursor(text: str | None) -> dict:
    if not text:
        return {}
    try:
        return json.loads(base64.urlsafe_b64decode(text.encode()))
    except ValueError as exc:
        raise MarketError("invalid_input", t("Unknown cursor")) from exc


class Instruments:
    def __init__(self, market):
        self.market = market
        self.identity = market.identity
        self._loads: dict[tuple[str, str, str], asyncio.Task] = {}
        self._first_pages: dict[tuple[str, str, str], asyncio.Event] = {}
        self._environments: dict[tuple[str, str], list[dict]] = {}
        self._discoveries: dict[tuple, tuple[float, list[str]]] = {}
        self._browse: tuple[float, list[dict]] | None = None
        # The last group each venue answered with and when: a venue that later fails or times out keeps its pairs
        # instead of emptying its section, for a while (a group from another channel must not pass for current).
        self._browse_last: dict[str, tuple[float, dict]] = {}
        # The head-start task, so a second call (start and a channel change in quick succession) joins the one running.
        self._warming: asyncio.Task | None = None
        # Callers share a lock only while looking up the same text, scope and set of enabled providers.
        self._discovery_locks: WeakValueDictionary[tuple, asyncio.Lock] = WeakValueDictionary()

    # ── directories ─────────────────────────────────────────────────────────

    def directories(self) -> list[tuple[str, str, str]]:
        """(source id, venue or market, family) of every directory a source can list."""
        found = []
        for source_id, entry in self.market.registry.entries.items():
            if "catalog" not in entry.descriptor["supports"] or not self.market.registry.usable(entry):
                continue
            for item in entry.coverage["rows"]:
                scope = item["scope"]
                for venue in scope.get("venues", []):
                    found.append((source_id, venue, "contracts"))
                if item["kind"] == "listings":
                    for market in scope.get("markets", []):
                        family = entry.source.catalog_family
                        found.append((source_id, market, family))
        return sorted(set(found))

    def start_loading(self, *, force: bool = False) -> None:
        states = {(c["venue"], c["family"]): c for c in self.identity.catalogs()}
        for source_id, venue, family in self.directories():
            state = states.get((venue, family))
            fresh = state and state["state"] == "ready" and state["loadedAt"] and \
                now_ns() - state["loadedAt"] < CATALOG_REFRESH_NS
            if fresh and not force:
                continue
            self.load(source_id, venue, family)

    def load(self, source_id: str, venue: str, family: str) -> asyncio.Task:
        key = (source_id, venue, family)
        task = self._loads.get(key)
        if task is None or task.done():
            self._first_pages[key] = asyncio.Event()
            task = self._loads[key] = asyncio.create_task(self._load(source_id, venue, family))
            self.market.track_task(task)
        return task

    async def _load(self, source_id: str, venue: str, family: str) -> None:
        await in_worker(self.identity.catalog_state, venue, family, "loading")
        try:
            scope = {"venues": [venue]} if family == "contracts" else {"markets": [venue]}
            cursor = None
            while True:
                candidates, cursor = await self.market.registry.call(source_id, "catalog", scope, "production", cursor)
                await in_worker(self.ingest, candidates, source_id)
                self._first_pages[(source_id, venue, family)].set()
                if cursor is None:
                    break
            await in_worker(self.identity.catalog_state, venue, family, "ready", revision=str(now_ns()))
            await self.market.after_catalog(source_id, venue, family)
        except MarketError as exc:
            await in_worker(self.identity.catalog_state, venue, family, "failed", exc.problem())
        finally:
            self._first_pages[(source_id, venue, family)].set()

    def ingest(self, candidates: list[dict], source_id: str, *, names: str = "replace") -> list[str]:
        """Store a directory page (its names replace older ones) or search answers (``names='fill'``)."""
        listings: dict[str, list[dict]] = {}
        contracts: dict[str, list[dict]] = {}
        for candidate in candidates:
            if candidate["type"] == "listing":
                listings.setdefault(candidate["market"], []).append(candidate)
            elif candidate["type"] == "contract":
                contracts.setdefault(candidate["instrument"]["venueId"], []).append(candidate["instrument"])
        ids = []
        for market, rows in listings.items():
            ids += self.identity.upsert_listings(market, rows, source=source_id, naming=names)
        for venue, rows in contracts.items():
            ids += self.identity.upsert_contracts(venue, rows)
        return ids

    async def environment_catalog(self, venue: str, environment: str) -> list[dict]:
        key = (venue, environment)
        if key not in self._environments:
            ranked = [sid for sid, entry in self.market.registry.entries.items()
                      if sid == venue and "catalog" in entry.descriptor["supports"]]
            if not ranked:
                raise MarketError("not_found", t("No {environment} directory for {venue}", environment=environment, venue=venue))
            candidates, _cursor_value = await self.market.registry.call(venue, "catalog", {"venues": [venue]},
                                                                        environment, None)
            # Shown like every other record (BTCUSDT.P, OKX), so OKX:BTCUSDT.P resolves in a test environment too.
            self._environments[key] = [presented(MarketInstrument.from_wire({**c["instrument"],
                                                                             "instrumentId": None}).wire_dict())
                                       for c in candidates if c["type"] == "contract"]
        return self._environments[key]

    # ── search and resolve ──────────────────────────────────────────────────

    async def search(self, value: dict, *, exact_code: bool = False) -> dict:
        query = value["query"].strip()
        limit = value.get("limit", 50)
        offset = _uncursor(value.get("cursor")).get("offset", 0)
        environment = value.get("environment", "production")
        constraint = value.get("constraint")
        if constraint:
            environment = constraint["environment"]
        if environment != "production" or constraint:
            return await self._environment_search(value, query, limit, offset, environment, constraint)
        venue, _, rest = query.partition(":")
        if rest and venue.lower() in self._venues():
            # EXCHANGE:SYMBOL, as TradingView's search box takes it (OKX:BTCUSDT.P): only that exchange.
            if value.get("venues") and venue.lower() not in value["venues"]:
                return {"results": [], "venues": self.venue_states(value), "nextCursor": None}
            query, value = rest.strip(), {**value, "venues": [venue.lower()]}
        elif rest and venue.upper() in MARKET_CALENDARS:
            market = venue.upper()
            if value.get("markets") and market not in value["markets"]:
                return {"results": [], "venues": self.venue_states(value), "nextCursor": None}
            _, normalized = parse_typed(f"{market}:{rest.strip()}")
            query, value = normalized, {**value, "markets": [market]}
        if query.upper().endswith("=X"):
            query = fx_canonical(query)
        kwargs = dict(markets=value.get("markets"), venues=value.get("venues"),
                      asset_classes=value.get("assetClasses"), market_types=value.get("marketTypes"),
                      include_inactive=value.get("includeInactive", False))
        sources = tuple(sid for sid, entry in self.market.registry.entries.items()
                        if "search" in entry.descriptor["supports"] and self.market.registry.usable(entry))
        key = (query.casefold(), tuple(sorted(value.get("markets") or ())), sources)
        expires, hits = self._discoveries.get(key, (0, []))
        cached = expires > time.monotonic()
        kwargs.update(limit=limit + 1, offset=offset)
        results = await in_worker(self.identity.search, query, discovered=hits if cached else (), **kwargs)
        # A local code prefix is enough while typing, EXCEPT crypto-only prefix matches (identityVersion 1)
        # must not suppress remote listing discovery (Yahoo) when searching equities/FX without a venue filter.
        asset_classes = value.get("assetClasses")
        crypto_only = bool(asset_classes) and set(asset_classes).issubset({"crypto", "tokenized_equity"})
        want_listing = not value.get("venues") and not crypto_only and "/" not in query
        pool = [r for r in results if r["instrument"]["identityVersion"] == 2] if want_listing else results
        exact_any = bool(results and results[0]["rank"] == 0) and not value.get("markets")
        if exact_code or query.startswith("^"):
            local_match = bool(pool and pool[0]["rank"] == 0) or exact_any
        else:
            local_match = bool(pool and (pool[0]["rank"] <= 1.5 or len(query) < 3)) or exact_any or (
                not want_listing and bool(results and (results[0]["rank"] <= 1.5 or len(query) < 3))
            )
        if sources and query and not cached and not offset and not value.get("venues") and not local_match:
            lock = self._discovery_locks.setdefault(key, asyncio.Lock())
            try:
                async with lock:
                    expires, hits = self._discoveries.get(key, (0, []))
                    if expires <= time.monotonic():
                        hits = await self.discover(query, value.get("markets"), sources)
                        self._discoveries[key] = (time.monotonic() + DISCOVERY_MEMORY, hits)
            except MarketError:
                if exact_code or not results:
                    raise
            else:
                results = await in_worker(self.identity.search, query, discovered=hits, **kwargs)
        more = len(results) > limit
        results = results[:limit]
        return {"results": [self.search_result(r) for r in results], "venues": self.venue_states(value),
                "nextCursor": _cursor({"offset": offset + limit}) if more else None}

    def _venues(self) -> set[str]:
        """Exchanges with a directory (the venue names ``resolve`` takes before a colon)."""
        return {sid for sid, entry in self.market.registry.entries.items() if "catalog" in entry.descriptor["supports"]}

    async def _environment_search(self, value, query, limit, offset, environment, constraint) -> dict:
        venue = constraint["venueId"] if constraint else (value.get("venues") or [None])[0]
        if venue is None:
            raise MarketError("invalid_input", t("Searching a test environment needs one venue"))
        records = await self.environment_catalog(venue, environment) if environment != "production" else \
            [r["instrument"] for r in self.identity.search(query, venues=[venue], limit=500)]
        text = query.upper().replace("-", "/")
        products = (constraint or {}).get("products") or value.get("marketTypes")
        allowed = set((constraint or {}).get("instrumentIds") or [])
        matches = []
        for record in records:
            if products and record["marketType"] not in products:
                continue
            if allowed and record["instrumentId"] not in allowed:
                continue
            symbol = record["symbol"].upper()
            if text in symbol or text in (record.get("base") or ""):
                rank = 0 if symbol == text else 1 if symbol.startswith(text) else 2
                matches.append((rank, len(symbol), record))
        matches.sort(key=lambda item: item[:2])
        page = matches[offset:offset + limit + 1]
        return {"results": [{"instrument": r, "matched": "contract", "formerCode": None,
                             "local": self.market.has_local(r["instrumentId"], environment), "series": []} for _a, _b, r in page[:limit]],
                "venues": [{"venue": venue, "venueName": place_name(venue), "family": "spot", "state": "ready",
                            "problem": None}],
                "nextCursor": _cursor({"offset": offset + limit}) if len(page) > limit else None}

    def search_result(self, item: dict, environment: str = "production") -> dict:
        record = item["instrument"]
        return {"instrument": record, "matched": item["matched"], "formerCode": item["formerCode"],
                "local": self.market.has_local(record["instrumentId"], environment),
                "series": self.market.extra_series(record)[:20] if environment == "production" else []}

    # ── the search window's exchange groups ────────────────────────────────

    def browse_changed(self) -> None:
        """Forget the exchange ranking: the data channel changed, or sources came and went. Each venue's last group is
        kept, so a failed re-read falls back to it rather than emptying that exchange's section."""
        self._browse = None

    def browse_venues(self) -> list[str]:
        """The crypto exchanges a search window can show: catalog-capable CCXT venues that are usable now.

        Deribit is left out: its batch ticker call needs a currency (BTC, ETH, ...) rather than answering every
        market at once, so it cannot be one of the window's ranked groups; its contracts are still found by a typed
        search."""
        return sorted({source_id for source_id, entry in self.market.registry.entries.items()
                       if getattr(entry.source, "id", None) == "ccxt" and source_id != "deribit"
                       and "catalog" in entry.descriptor["supports"]
                       and self.market.registry.usable(entry)})

    async def warm_browse(self) -> None:
        """Load each browsable venue's market list in the background, so the first search window ranks it without
        paying for the load (Gate's list takes ten seconds the first time). A venue that fails is left to the window's
        own report; this is only a head start, never a requirement. One run at a time: a second caller joins it."""
        running = self._warming
        if running is not None and not running.done():
            await running
            return
        self._warming = asyncio.current_task()
        await self._warm_browse()

    async def _warm_browse(self) -> None:
        gate = asyncio.Semaphore(BROWSE_CONCURRENCY)

        async def warm(venue: str) -> None:
            async with gate:
                with contextlib.suppress(Exception):
                    await asyncio.wait_for(self.market.registry.entry(venue).source.markets(venue), BROWSE_WARM_SECONDS)

        await asyncio.gather(*(warm(venue) for venue in self.browse_venues()))

    async def browse(self, value: dict) -> dict:
        """The exchange groups a search window shows before anything is typed, ordered by BTC 24-hour quote volume."""
        groups = await self._browse_groups()
        venue = value.get("venue")
        if venue:
            groups = [group for group in groups if group["venueId"] == venue]
        return {"venues": groups}

    def _preferred_venues(self) -> list[str]:
        """Every browsable venue, the channel's own venues first: the first wave holds its busiest exchanges."""
        preference = {venue: index for index, venue in enumerate(network.venue_preference())}
        return sorted(self.browse_venues(), key=lambda venue: (preference.get(venue, len(preference)), venue))

    async def _browse_groups(self) -> list[dict]:
        cached = self._browse
        if cached is not None and cached[0] > time.monotonic():
            return cached[1]
        venues = self._preferred_venues()
        # One batch request per venue, a bounded wave at a time and the channel's nearest venues first: the window
        # opens on what answers, a venue that does not answer is one reported group rather than a wait, and the
        # busiest exchange is asked before the queue fills with the rest.
        gate = asyncio.Semaphore(BROWSE_CONCURRENCY)

        async def group(venue: str) -> dict:
            async with gate:
                return await self._venue_group(venue)

        groups = list(await asyncio.gather(*(group(venue) for venue in venues)))
        preference = {venue: index for index, venue in enumerate(network.venue_preference())}
        # Ranking is by volume; a venue with no measured volume goes last, and the channel's preferred venues come
        # first when volumes rank the same.
        groups.sort(key=lambda item: (item["_volume"] is None, -(item["_volume"] or 0.0),
                                      preference.get(item["venueId"], len(preference)), item["venueId"]))
        # A window with a blank or failed section is a snapshot taken while that venue is still answering (its
        # clients are rebuilt when the data channel changes): it is not kept as the minute's ranking, so the next
        # open (or Retry) asks again. A window whose venues returned pairs — a last known group included — is kept.
        warming = any(item["problem"] is not None or not item["instruments"] for item in groups)
        public = [{key: value for key, value in item.items() if not key.startswith("_")} for item in groups]
        self._browse = None if warming else (time.monotonic() + BROWSE_SECONDS, public)
        return public

    async def _venue_tickers(self, venue: str, name: str) -> tuple[dict, dict, dict | None]:
        """One venue's markets and batch tickers, or the problem that kept them from answering."""
        try:
            markets, tickers = await asyncio.wait_for(self._tickers(venue), BROWSE_TIMEOUT)
        except TimeoutError:
            return {}, {}, MarketError("source_unavailable", t("{Source} didn't answer in time", Source=name),
                                       source_id=venue).problem()
        except MarketError as exc:
            return {}, {}, exc.problem()
        except Exception as exc:  # noqa: BLE001 - one venue's failure is its own group, not the whole window
            return {}, {}, MarketError("source_unavailable",
                                       t("Can't reach {Source}. Check your network or proxy.", Source=name),
                                       source_id=venue, details={"reason": str(exc)}).problem()
        return markets, tickers, None

    async def _venue_group(self, venue: str) -> dict:
        name = place_name(venue)
        markets, tickers, problem = await self._venue_tickers(venue, name)
        if problem is None and not (markets and tickers):
            # An empty answer is a venue that is still warming after its clients were rebuilt (a data-channel
            # change), not an exchange with nothing to trade: ask once more, then report it rather than caching
            # an empty section.
            await asyncio.sleep(BROWSE_WARMING_DELAY)
            markets, tickers, problem = await self._venue_tickers(venue, name)
        if problem is None and not (markets and tickers):
            problem = MarketError("source_unavailable", t("{Source} didn't answer in time", Source=name),
                                  source_id=venue).problem()
        if problem is not None:
            previous = self._browse_last.get(venue)
            if previous is None or time.monotonic() - previous[0] > BROWSE_LAST_SECONDS:
                return {"venueId": venue, "venueName": name, "volume": None, "problem": problem,
                        "instruments": [], "_volume": None}
            # The pair list is the last one the venue gave, and saying so: its section keeps pairs rather than going
            # blank, without passing an old snapshot off as this channel's answer.
            stale = MarketError("source_unavailable", t("{Source} didn't answer; showing its last list", Source=name),
                                source_id=venue).problem()
            return {**previous[1], "problem": stale, "_stale": True}
        group = self._venue_ranking(venue, markets, tickers)
        if group["instruments"]:
            self._browse_last[venue] = (time.monotonic(), group)
        return group

    async def _tickers(self, venue: str) -> tuple[dict, dict]:
        """A venue's whole spot market in one batch ticker request. It goes through the source's own call mapping, so
        a refusal or rate limit keeps its code and retry time, and through the CCXT client's shared request queue."""
        entry = self.market.registry.entry(venue)
        source = entry.source
        client = source.client(venue)
        fetch_tickers = getattr(client, "fetch_tickers", None)
        if not client.has.get("fetchTickers") or fetch_tickers is None:
            raise MarketError("unsupported", t("{Source} can't list every instrument at once", Source=place_name(venue)),
                              source_id=venue)
        markets = await source.markets(venue)
        # A client that defaults to derivatives (Bybit, Hyperliquid) answers swap tickers unless spot is asked for.
        params = {} if client.options.get("defaultType") in (None, "spot") else {"type": "spot"}
        tickers = await source._call(venue, fetch_tickers, None, params)  # the source's error mapping and retry time
        return markets, tickers if isinstance(tickers, dict) else {}

    def _venue_ranking(self, venue: str, markets: dict, tickers: dict) -> dict:
        volumes = {}
        for symbol, market in markets.items():
            if not market.get("spot") or market.get("quote") not in BROWSE_QUOTES:
                continue
            if market.get("active") is False:  # delisted: the venue still lists it but it cannot be traded
                continue
            volume = quote_volume(tickers.get(symbol))
            if volume is not None:
                volumes[symbol] = volume
        # The venue's size as its BTC market's 24-hour quote volume; failing that, its whole spot market's.
        btc = next((volumes[symbol] for quote in BROWSE_QUOTES for symbol, market in markets.items()
                    if market.get("base") == "BTC" and market.get("quote") == quote and symbol in volumes), None)
        measured = btc if btc is not None else (sum(volumes.values()) if volumes else None)
        ranked = sorted(volumes.items(), key=lambda item: item[1], reverse=True)[:BROWSE_INSTRUMENTS]
        instruments = [record for record in (self._browse_record(venue, markets[symbol]) for symbol, _ in ranked)
                       if record is not None]
        # The contracts of the same bases follow the spot pairs: a window with nothing typed is where a trader looks
        # for the perpetual of a coin, not only its spot pair.
        instruments += self._perpetuals(venue, markets, [symbol for symbol, _ in ranked])
        return {"venueId": venue, "venueName": place_name(venue),
                "volume": volume_text(measured) if measured is not None else None,
                "problem": None, "instruments": instruments, "_volume": measured}

    def _perpetuals(self, venue: str, markets: dict, ranked: list[str]) -> list[dict]:
        """The venue's linear perpetuals for the busiest spot bases, at most BROWSE_PERPETUALS of them."""
        records = []
        used = set()
        for symbol in ranked:
            market = self._perpetual_market(markets, markets[symbol])
            if market is None or market["symbol"] in used:
                continue
            record = self._browse_record(venue, market)
            if record is None:
                continue
            used.add(market["symbol"])
            records.append(record)
            if len(records) >= BROWSE_PERPETUALS:
                break
        return records

    @staticmethod
    def _perpetual_market(markets: dict, spot: dict) -> dict | None:
        """One spot market's perpetual on the same venue: the same base and quote (BTC/USDT -> BTC/USDT:USDT) first,
        then a linear swap on the base quoted in one of the ranking currencies; nothing when the venue has none."""
        base, quote = spot.get("base"), spot.get("quote")
        if not base:
            return None
        swaps = sorted((market for market in markets.values()
                        if market.get("swap") and market.get("linear") and market.get("expiry") is None
                        and market.get("active") is not False and market.get("base") == base),
                       key=lambda market: market["symbol"])
        same = [market for market in swaps if market.get("quote") == quote]
        settled = [market for market in same if market.get("settle") == quote]
        return next(iter(settled or same or [market for market in swaps if market.get("quote") in BROWSE_QUOTES]), None)

    def _browse_record(self, venue: str, market: dict) -> dict | None:
        """The instrument record of one CCXT market, as the search results carry them."""
        from .sources.crypto import record_of

        try:
            record = MarketInstrument.from_wire({**record_of(venue, market, {}), "instrumentId": None}).wire_dict()
        except (TypeError, ValueError, KeyError):  # a market shape Market cannot name is left out, not fatal
            return None
        stored = self.identity.record(record["instrumentId"]) if self.identity is not None else None
        if stored is not None and stored.get("name") is not None:
            record["name"] = stored["name"]
        return presented(record)

    def venue_states(self, value: dict) -> list[dict]:
        states = []
        for catalog in self.identity.catalogs():
            if catalog["family"] not in ("listings", "contracts"):
                continue  # code histories are not directories
            family = "listings" if catalog["family"] == "listings" else "spot"
            if value.get("markets") and catalog["venue"] not in value["markets"] and family == "listings":
                continue
            if value.get("venues") and catalog["venue"] not in value["venues"] and family != "listings":
                continue
            states.append({"venue": catalog["venue"], "venueName": place_name(catalog["venue"]), "family": family,
                           "state": catalog["state"], "problem": catalog["problem"]})
        return states

    async def discover(self, query: str, markets: list[str] | None, sources: tuple[str, ...]) -> list[str]:
        """Ask sources that search (Yahoo) once and keep the results that have prices."""
        hits = []
        for source_id in sources:
            entry = self.market.registry.entry(source_id)
            candidates = await self.market.registry.call(source_id, "search", query, {"markets": markets or []}, 10)
            listings = [c for c in candidates if c["type"] == "listing" and (not markets or c["market"] in markets)]
            checker = getattr(entry.source, "has_prices", None)
            if checker is not None:
                exact = [c for c in listings if c["code"].casefold() == query.casefold()]
                full_names = [c for c in listings if (c.get("name") or "").casefold() == query.casefold()]
                candidates = exact or full_names or listings[:3]
                verified = await asyncio.gather(*(checker(c["code"], c["market"]) for c in candidates),
                                                return_exceptions=True)
                listings = [c for c, ok in zip(candidates, verified, strict=True) if ok is True]
                for answer in verified:
                    if isinstance(answer, BaseException) and (not listings or not isinstance(answer, MarketError)):
                        raise answer
            if listings:
                hits.extend(await in_worker(self.ingest, listings, source_id, names="fill"))
        return hits

    async def resolve(self, value: dict) -> dict:
        text = value["text"].strip()
        at = int(value["at"]) if value.get("at") else None
        environment = value.get("environment", "production")
        if ":" in text and text.split(":", 1)[0].lower() not in {m.lower() for m in MARKET_CALENDARS}:
            venue, symbol = text.split(":", 1)
            return await self._resolve_contract(venue.lower(), symbol.upper(), environment)
        if value.get("venueId"):
            return await self._resolve_base(text.upper(), value)
        market, code = parse_typed(text)
        if value.get("market"):
            market = value["market"]
        candidates = []
        markets = [market] if market else list(MARKET_CALENDARS)
        for name in markets:
            for variant in market_codes(name, code):
                found = self.identity.find_code(name, variant, at)
                if found:
                    candidates.append(found)
                    break
        if not candidates and at is None:
            result = await self.search({"query": code, "markets": [market] if market else None, "limit": 10},
                                       exact_code=True)
            wanted = {variant.upper() for name in markets for variant in market_codes(name, code)}
            exact = [r for r in result["results"] if r["instrument"]["symbol"].upper() in wanted
                     or (r["formerCode"] or {}).get("code", "").upper() in wanted]
            candidates = [r["instrument"]["instrumentId"] for r in exact]
        candidates = list(dict.fromkeys(candidates))
        if not candidates:
            raise MarketError("not_found", t("No instrument matches {text}", text=text))
        if len(candidates) > 1:
            raise MarketError("ambiguous", t("{text} matches several instruments", text=text),
                              details={"candidates": [self.identity.record(c) for c in candidates[:10]]})
        record = self.identity.record(candidates[0])
        # The symbol resolves as a current code when it is one of the market's spellings (2330.TW for 2330), and as a
        # former code only when the instrument now carries another one.
        wanted = {variant.upper() for name in markets for variant in market_codes(name, code)}
        matched = "code" if record["symbol"].upper() in wanted else "former_code"
        return {"instrument": record, "matched": matched}

    async def _resolve_contract(self, venue: str, symbol: str, environment: str) -> dict:
        def matching(records):
            # CCXT symbols and the exchange's chart labels both identify an exact, non-retired contract.
            return [r for r in records if (r["symbol"].upper() == symbol or "/" not in symbol
                    and r["displaySymbol"].upper() == symbol) and r.get("retiredAt") is None]

        if environment != "production":
            exact = matching(await self.environment_catalog(venue, environment))
        else:
            for first_page in (True, False):
                await self._directory_loaded(venue, first_page=first_page)
                exact = matching(r["instrument"] for r in self.identity.search(symbol, venues=[venue], limit=50))
                if exact:
                    break
        if not exact:
            self._directory_failed(venue)
            raise MarketError("not_found", t("Symbol {symbol} not found", symbol=symbol))
        return {"instrument": exact[0], "matched": "contract"}

    async def _resolve_base(self, base: str, value: dict) -> dict:
        await self._directory_loaded(value["venueId"])
        records = [r["instrument"] for r in self.identity.search(base, venues=[value["venueId"]], limit=200)]
        records = [r for r in records if (r.get("base") or "").upper() == base and r.get("retiredAt") is None
                   and (not value.get("marketType") or r["marketType"] == value["marketType"])
                   and (not value.get("quote") or r.get("quote") == value["quote"].upper())
                   and (not value.get("settle") or r.get("settle") == value["settle"].upper())]
        if not records:
            self._directory_failed(value["venueId"])
            raise MarketError("not_found", t("No {base} contract on {venueId}", base=base, venueId=value['venueId']))
        if len(records) > 1:
            raise MarketError("ambiguous", t("{base} matches several contracts", base=base), details={"candidates": records[:10]})
        return {"instrument": records[0], "matched": "contract"}

    async def _directory_loaded(self, venue: str, *, first_page=False) -> None:
        """A venue's contracts are resolved from its whole directory: a load still running (first
        start) or never made is awaited."""
        state = next((c for c in self.identity.catalogs() if (c["venue"], c["family"]) == (venue, "contracts")), None)
        if state is None or state["state"] == "loading":
            sources = [s for s, v, f in self.directories() if v == venue and f == "contracts"]
            if sources:
                task = self.load(sources[0], venue, "contracts")
                if first_page:
                    await self._first_pages[(sources[0], venue, "contracts")].wait()
                    if task.done():
                        task.result()
                else:
                    await task

    def _directory_failed(self, venue: str) -> None:
        """Nothing matched and the venue's directory could not load: the load's own error is the answer."""
        state = next((c for c in self.identity.catalogs() if (c["venue"], c["family"]) == (venue, "contracts")), None)
        if state is not None and state["state"] == "failed" and state["problem"]:
            problem = state["problem"]
            raise MarketError(problem["code"], problem["message"], source_id=problem.get("sourceId"),
                              status=problem.get("status"))

    # ── get ─────────────────────────────────────────────────────────────────

    def accept_record(self, record: dict) -> dict:
        """A record from elsewhere (workspace, export, another machine) → a local id."""
        with self.identity._write:
            return self._accept_record(record)

    def _accept_record(self, record: dict) -> dict:
        instrument_id = record["instrumentId"]
        survivor = self.identity.survivor(instrument_id)
        if survivor is not None:
            return {"kind": "known", "id": survivor}
        if record["identityVersion"] == 1:
            if record["venueId"].upper() in MARKET_CALENDARS:
                # A listing rebuilt as a contract (its id dropped) is another instrument; it must not become one here.
                raise MarketError("invalid_input", t("{symbol} on {venueId} is a listing; send the record with the id Market assigned (identity version 2)", symbol=record['symbol'], venueId=record['venueId']))
            checked = MarketInstrument.from_wire(record).wire_dict()
            self.identity.upsert_contracts(checked["venueId"], [checked])
            return {"kind": "known", "id": checked["instrumentId"]}
        market, code = record["venueId"], record["symbol"]
        rows = self.identity.db().execute(
            "select distinct id from codes where market=? and code=? collate nocase", (market, code)).fetchall()
        local = []
        for (candidate,) in rows:
            other = self.identity.record(candidate)
            if other is None or other["symbol"].upper() != code.upper():
                continue
            if record.get("listedFrom") and other.get("listedFrom") and record["listedFrom"] != other["listedFrom"]:
                continue
            local.append(other)
        if not local:
            if rows:
                return {"kind": "missing", "candidates": [self.identity.record(r[0]) for r in rows[:10]]}
            self.identity.adopt(MarketInstrument.from_wire(record).wire_dict())
            return {"kind": "adopted", "id": instrument_id}
        if len(local) > 1:
            return {"kind": "missing", "candidates": local[:10]}
        self.identity.alias(instrument_id, local[0]["instrumentId"], record)
        return {"kind": "alias", "id": local[0]["instrumentId"]}

    # ── catalog ─────────────────────────────────────────────────────────────

    async def catalog(self, value: dict) -> dict:
        venue, environment = value["venueId"], value.get("environment", "production")
        cursor, limit = _uncursor(value.get("cursor")), value["limit"]
        products = value.get("products")
        if environment != "production":
            records = await self.environment_catalog(venue, environment)
            if products:
                records = [r for r in records if r["marketType"] in products]
            offset = cursor.get("offset", 0)
            page = records[offset:offset + limit]
            return {"instruments": page, "nextCursor": _cursor({"offset": offset + limit}) if offset + limit < len(records) else None,
                    "revision": f"{environment}:{len(records)}", "complete": True, "loadedAt": str(now_ns()),
                    "environment": environment}
        states = {(c["venue"], c["family"]): c for c in self.identity.catalogs()}
        family = "listings" if venue in MARKET_CALENDARS else "contracts"
        state = states.get((venue, family))
        if state is None or state["state"] == "loading":
            sources = [s for s, v, f in self.directories() if v == venue and f == family]
            if not sources:
                raise MarketError("not_found", t("No directory for {venue}", venue=venue))
            await self.load(sources[0], venue, family)
            state = {(c["venue"], c["family"]): c for c in self.identity.catalogs()}[(venue, family)]
        if cursor and cursor.get("revision") != state["revision"]:
            raise MarketError("invalid_input", t("The directory changed; start again without a cursor"))
        kinds = ("listing",) if family == "listings" else ("contract",)
        records = self.identity.catalog_page(venue, kinds=kinds, asset_classes=value.get("assetClasses"),
                                             market_types=products, include_inactive=value.get("includeInactive", False),
                                             after=cursor.get("after"), limit=limit + 1)
        more = len(records) > limit
        records = records[:limit]
        return {"instruments": records,
                "nextCursor": _cursor({"after": records[-1]["instrumentId"], "revision": state["revision"]}) if more else None,
                "revision": state["revision"] or "0", "complete": state["state"] == "ready",
                "loadedAt": str(state["loadedAt"] or now_ns()), "environment": environment}
