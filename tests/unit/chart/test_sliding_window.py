"""Backend tests for features integrated from upstream v0.3.90 into main's 100,000-bar
sliding resident window:

- Scoped request.security / PointsFeed isolation for historical windows
- Anchored VWAP pre-window prefix accuracy, missing-volume parity, Heikin Ashi, revision cache
- Renko pinned box_size across the switch to a private extended feed
- FileRef streaming export + GET /charts/export/{download_id}
- Pine series snapshot / writer drain resilience and scoped secondary feeds
- ProjectedFeed re-seed when its base left-trims at the cap
- Native derived bounded reads: far backward jump restart + replay range extension
"""
from __future__ import annotations

import asyncio
import hashlib
from pathlib import Path
from types import SimpleNamespace

from fastapi.testclient import TestClient

from modules.chart.backend import avwap, routes
from modules.chart.backend.app import ChartApp
from modules.chart.backend.derived import PointsFeed
from modules.chart.backend.document import COMMANDS
from modules.chart.backend.marketdata import Market
from modules.chart.backend.pine.engine import PineEngine
from modules.chart.backend.wire import (
    Backfill,
    ChartCommit,
    ChartCreate,
    ExportChart,
)
from tests.unit.chart.fake_market import BTC, ETH, FakeMarket, series_of

MINUTE = 60_000
BASE_TS = 1_609_459_200_000  # 2021-01-01T00:00:00Z


def make_rows(count: int, *, start_ms: int = BASE_TS, step_ms: int = MINUTE,
              base_price: float = 100.0, amp: float = 1.0, missing_vol_at: set[int] | None = None) -> list[dict]:
    rows = []
    px = base_price
    for i in range(count):
        delta = amp * (((i % 7) - 3) * 0.25)
        o = px
        c = max(1.0, o + delta)
        h = max(o, c) + amp * 0.5
        lo = max(0.5, min(o, c) - amp * 0.5)
        vol = None if (missing_vol_at and i in missing_vol_at) else (10.0 + (i % 13) * 2.5)
        rows.append({
            "time": start_ms + i * step_ms,
            "closeTime": start_ms + (i + 1) * step_ms,
            "open": o,
            "high": h,
            "low": lo,
            "close": c,
            "volume": vol,
        })
        px = c
    return rows


def commit(chart_id: str, revision: int, *commands: dict) -> ChartCommit:
    return ChartCommit(chartId=chart_id, baseRevision=revision, commands=COMMANDS.validate_python(list(commands)))


class Reader:
    def __init__(self, stream):
        self.stream = stream
        self.items: list[dict] = []

    async def until(self, predicate, timeout: float = 15.0) -> dict:
        async def wait():
            while True:
                item = await anext(self.stream)
                self.items.append(item)
                if predicate(item):
                    return item
        return await asyncio.wait_for(wait(), timeout)


async def wait_new_session(market: FakeMarket, prev_count: int):
    for _ in range(500):
        if len(market.sessions) > prev_count:
            return market.sessions[-1]
        await asyncio.sleep(0.01)
    raise AssertionError(f"Expected new session after {prev_count}, got {len(market.sessions)}")


def test_dual_chart_same_symbol_request_security_and_points_feed_isolation(tmp_path):
    """Chart B jumped to 2021 loading request.security + PointsFeed uses its own scoped supply
    and produces ZERO contamination or overwrite on Chart A (live 2026) or live alerts."""
    async def main():
        market = FakeMarket()
        hist_2021 = make_rows(500, start_ms=BASE_TS, base_price=30_000.0)
        live_2026 = make_rows(500, start_ms=BASE_TS + 5 * 365 * 86_400_000, base_price=95_000.0)
        market.histories[ETH["instrumentId"]] = hist_2021 + live_2026

        engine = PineEngine(tmp_path / "logs")
        recorded_supplies: list[tuple[str, str, str, int | None, int | None]] = []

        def fake_supply_scoped(scope: str, symbol: str, tf: str, start: int | None, end: int | None):
            recorded_supplies.append((scope, symbol, tf, start, end))
            return lambda: None

        engine.supply_scoped = fake_supply_scoped

        # Register Chart A (live 2026) and Chart B (historical 2021) on same symbol.
        syminfo = {"prefix": "OKX", "description": "BTC/USDT", "ticker": "BTC/USDT",
                   "currency": "USDT", "basecurrency": "BTC", "period": "1", "type": "crypto",
                   "timezone": "UTC", "mintick": 0.01, "pricescale": 100}
        def cols_of(rows):
            return {k: [r[k] for r in rows] for k in ("time", "closeTime", "open", "high", "low", "close", "volume")}

        engine.set_series("live_btc", syminfo, cols_of(live_2026), None, whole=True, historical=False)
        engine.set_series("hist_btc@chartB", syminfo, cols_of(hist_2021), None, whole=True, historical=True)

        assert engine.feeds["live_btc"]["scope"] == ""
        assert engine.feeds["hist_btc@chartB"]["scope"] == "hist_btc@chartB"

        # Simulate worker requesting ("OKX:ETH/USDT", "60") for Chart A (scope="") and Chart B (scope="hist_btc@chartB").
        dummy_worker = SimpleNamespace(secondaries=set(), state=lambda: ("down", "stub"))
        inst_a = SimpleNamespace(key="live_btc", needs=set())
        inst_b = SimpleNamespace(key="hist_btc@chartB", needs=set())

        engine.need(dummy_worker, ("", "OKX:ETH/USDT", "60"), inst_a)
        engine.need(dummy_worker, ("hist_btc@chartB", "OKX:ETH/USDT", "60"), inst_b)

        assert len(recorded_supplies) == 2
        assert recorded_supplies[0][0] == "" and recorded_supplies[0][4] is None
        assert recorded_supplies[1][0] == "hist_btc@chartB" and recorded_supplies[1][4] == hist_2021[-1]["closeTime"]

        # Supply distinct secondary data for live ("") vs historical ("hist_btc@chartB").
        engine.set_secondary(("", "OKX:ETH/USDT", "60"), cols_of(live_2026), None)
        engine.set_secondary(("hist_btc@chartB", "OKX:ETH/USDT", "60"), cols_of(hist_2021), None)

        # Verify Chart A's global live secondary is completely untouched by Chart B's 2021 data!
        assert engine.secondaries[("OKX:ETH/USDT", "60")]["columns"]["time"][0] == live_2026[0]["time"]
        assert engine.secondaries[("hist_btc@chartB", "OKX:ETH/USDT", "60")]["columns"]["time"][0] == hist_2021[0]["time"]

        # Failing Chart B's scoped secondary must NOT drop or fail Chart A's global live secondary!
        engine.secondary_failed(("hist_btc@chartB", "OKX:ETH/USDT", "60"), "historical gap")
        assert ("OKX:ETH/USDT", "60") in engine.secondaries
        assert ("hist_btc@chartB", "OKX:ETH/USDT", "60") not in engine.secondaries

        # Verify bounded PointsFeed reads historical points without opening a live market.session.
        m = Market(market)
        market.derived_histories[("testprov", "metric")] = [
            {"time": hist_2021[0]["time"], "value": 11.5},
            {"time": hist_2021[10]["time"], "value": 12.5},
            {"time": live_2026[0]["time"], "value": 99.9},
        ]
        failed_msgs: list[str] = []
        pf = PointsFeed(
            m, BTC, "@testprov/metric", "1m", failed_msgs.append,
            start_ms=hist_2021[0]["time"], end_ms=hist_2021[20]["closeTime"],
        )
        sessions_before = len(market.sessions)
        await pf.open()
        assert pf.ready.is_set()
        assert not failed_msgs
        assert len(market.sessions) == sessions_before  # zero live session opened!
        assert pf.forming is None
        assert pf.times == [hist_2021[0]["time"], hist_2021[10]["time"]]
        assert all(c <= 12.5 for c in pf.columns["close"])  # never leaked 2026 value 99.9!
        await pf.close()
        await engine.close()

    asyncio.run(main())


def test_avwap_pre_window_prefix_exact_parity_missing_volume_heikin_ashi_and_cache(tmp_path):
    """Anchored VWAP pre-window prefix matches direct calculation from origin to < 1e-9,
    preserves missing-volume semantics, supports Heikin Ashi, and invalidates on revision change."""
    async def main():
        market = FakeMarket()
        rows = make_rows(2_000, start_ms=BASE_TS, base_price=250.0, amp=2.0)
        market.older = rows
        m = Market(market)
        series = series_of(BTC, "1m")
        cache = avwap.AvwapPrefixCache()

        anchor_idx = 100
        win_idx = 1_200
        anchor_ms = rows[anchor_idx]["time"]
        window_start_ms = rows[win_idx]["time"]

        # Direct full-series reference VWAP from anchor_idx to end.
        direct_pv = 0.0
        direct_v = 0.0
        for row in rows[anchor_idx:]:
            tp = (row["high"] + row["low"] + row["close"]) / 3.0
            direct_pv += tp * row["volume"]
            direct_v += row["volume"]
        direct_vwap = direct_pv / direct_v

        # Backend prefix over [anchor_ms, window_start_ms) + in-window accumulation.
        prefix = await avwap.compute_avwap_prefix(
            m, BTC, series, anchor_ms, window_start_ms, chart_type="candles", revision_hint=1, cache=cache,
        )
        assert prefix["barCount"] == win_idx - anchor_idx
        assert prefix["missingVolumeCount"] == 0
        assert prefix["hasGap"] is False

        comb_pv = prefix["cumPV"]
        comb_v = prefix["cumV"]
        for row in rows[win_idx:]:
            tp = (row["high"] + row["low"] + row["close"]) / 3.0
            comb_pv += tp * row["volume"]
            comb_v += row["volume"]
        combined_vwap = comb_pv / comb_v
        assert abs(combined_vwap - direct_vwap) < 1e-9

        # Cache hit on same revision (zero extra reads).
        reads_after_first = len(market.reads)
        prefix_cached = await avwap.compute_avwap_prefix(
            m, BTC, series, anchor_ms, window_start_ms, chart_type="candles", revision_hint=1, cache=cache,
        )
        assert prefix_cached == prefix
        assert len(market.reads) == reads_after_first

        # Revision increment invalidates cache and triggers a fresh read.
        prefix_rev2 = await avwap.compute_avwap_prefix(
            m, BTC, series, anchor_ms, window_start_ms, chart_type="candles", revision_hint=2, cache=cache,
        )
        assert len(market.reads) > reads_after_first
        assert abs(prefix_rev2["cumPV"] - prefix["cumPV"]) < 1e-9

        # Missing-volume semantics parity: any None volume in prefix increments missingVolumeCount.
        rows_missing = make_rows(500, start_ms=BASE_TS, missing_vol_at={150, 220})
        market.older = rows_missing
        prefix_missing = await avwap.compute_avwap_prefix(
            m, BTC, series, rows_missing[50]["time"], rows_missing[300]["time"],
            chart_type="candles", revision_hint=3, cache=cache,
        )
        assert prefix_missing["missingVolumeCount"] == 2

        # Heikin Ashi projection support.
        market.older = rows[:400]
        prefix_ha = await avwap.compute_avwap_prefix(
            m, BTC, series, rows[20]["time"], rows[200]["time"],
            chart_type="heikin_ashi", revision_hint=4, cache=cache,
        )
        assert prefix_ha["barCount"] == 180
        assert prefix_ha["cumV"] > 0 and prefix_ha["cumPV"] > 0

        # End-to-end ChartApp.avwap_prefix route handler check.
        market.older = rows
        app = ChartApp(market, tmp_path / "data", tmp_path / "indicators")
        cid = (await app.create_chart("w1", ChartCreate(instrumentId=BTC["instrumentId"], timeframe="1m")))["chartId"]
        reader = Reader(await app.chart_stream("w1", cid))
        (await market.session(BTC["instrumentId"])).replace(rows[win_idx:], has_more_before=True)
        await reader.until(lambda x: x["type"] == "bars" and x["op"] == "replace")
        from modules.chart.backend.wire import AvwapPrefixRequest
        route_res = await app.avwap_prefix("w1", AvwapPrefixRequest(
            chartId=cid, anchorTime=anchor_ms, windowStart=window_start_ms,
        ))
        assert abs(route_res["cumPV"] - prefix["cumPV"]) < 1e-9
        assert abs(route_res["cumV"] - prefix["cumV"]) < 1e-9
        await app.close()

    asyncio.run(main())


def test_renko_pins_resolved_box_size_across_private_sliding_feed_switch(tmp_path):
    """Switching an auto-box Renko chart to a private sliding feed pins the initial box_size
    so ATR(14) on the historical slice does not jump brick height."""
    async def main():
        market = FakeMarket()
        # Historical slice has 10x larger amplitude than recent slice!
        old_rows = make_rows(15_000, start_ms=BASE_TS, base_price=500.0, amp=20.0)
        recent_rows = make_rows(10_000, start_ms=old_rows[-1]["time"] + MINUTE, base_price=500.0, amp=0.5)
        all_rows = old_rows + recent_rows
        market.older = all_rows

        app = ChartApp(market, tmp_path / "data", tmp_path / "indicators")
        state = await app.create_chart("w1", ChartCreate(instrumentId=BTC["instrumentId"], timeframe="1m"))
        cid = state["chartId"]
        await app.commit("w1", commit(cid, 1, {"type": "chart_type.set", "chartType": "renko"}))
        reader = Reader(await app.chart_stream("w1", cid))
        live_session = await market.session(BTC["instrumentId"])
        live_session.replace(recent_rows, has_more_before=True)
        first = await reader.until(lambda x: x["type"] == "bars" and x["op"] == "replace")
        initial_box = first["boxSize"]
        assert initial_box is not None and initial_box > 0

        # Jump back into high-volatility old_rows -> private sliding feed MUST keep initial_box pinned!
        prev_n = len(market.sessions)
        bf_task = asyncio.create_task(app.backfill("w1", Backfill(chartId=cid, to=old_rows[2_000]["time"])))
        priv_session = await wait_new_session(market, prev_n)
        priv_session.replace(recent_rows, has_more_before=True)
        await bf_task
        flow = app.flow("w1", cid)
        assert flow._pinned_box_size == initial_box
        assert flow.feed.projected is True
        assert flow.feed.spec is not None
        assert flow.feed.spec.box_size == initial_box

        # The pinned box_size stays with the extended private window until the series changes.
        assert flow.feed.spec.box_size == initial_box
        await app.close()

    asyncio.run(main())


def test_50k_bar_export_uses_fileref_and_streaming_download_without_inline_base64(tmp_path):
    """Exporting 50,000 bars returns FileRef + downloadId (no inline base64 data) and streams via GET."""
    async def main():
        market = FakeMarket()
        rows = make_rows(50_000, start_ms=BASE_TS)
        market.older = rows
        app = ChartApp(market, tmp_path / "data", tmp_path / "indicators")
        state = await app.create_chart("w1", ChartCreate(instrumentId=BTC["instrumentId"], timeframe="1m"))
        cid = state["chartId"]
        reader = Reader(await app.chart_stream("w1", cid))
        live_session = await market.session(BTC["instrumentId"])
        live_session.replace(rows, has_more_before=False)
        await reader.until(lambda x: x["type"] == "bars" and x["op"] == "replace")

        res = await app.export_chart("w1", ExportChart(chartId=cid, format="csv"))
        assert res["rows"] == 50_000
        assert "data" not in res
        assert res["downloadId"]
        assert res["file"]["bytes"] > 1_000_000
        file_path = Path(res["file"]["path"])
        assert file_path.is_file()

        # Verify GET /charts/export/{download_id} streams exact file bytes matching sha256.
        client = TestClient(routes.router(app))
        resp = client.get(f"/charts/export/{res['downloadId']}", headers={"x-talyx-workspace": "w1"})
        assert resp.status_code == 200
        assert hashlib.sha256(resp.content).hexdigest() == res["file"]["sha256"]
        assert resp.text.splitlines()[0].startswith("time,closeTime,open,high,low,close,volume")
        assert len(resp.text.splitlines()) == 50_001

        # Missing download_id returns 404.
        missing = client.get("/charts/export/does-not-exist", headers={"x-talyx-workspace": "w1"})
        assert missing.status_code == 404

        # Cross-workspace download is strictly forbidden (returns 404).
        cross_ws = client.get(f"/charts/export/{res['downloadId']}", headers={"x-talyx-workspace": "w2"})
        assert cross_ws.status_code == 404

        # Expired download (> 24h old) returns 404 and is evicted.
        owner, fpath, mtype, fname, _created = app._export_downloads[res["downloadId"]]
        app._export_downloads[res["downloadId"]] = (owner, fpath, mtype, fname, 0.0)
        expired = client.get(f"/charts/export/{res['downloadId']}", headers={"x-talyx-workspace": "w1"})
        assert expired.status_code == 404
        assert res["downloadId"] not in app._export_downloads
        await app.close()

    asyncio.run(main())


def test_pine_series_message_snapshot_and_process_writer_drain_resilience(tmp_path):
    """series_message() snapshots column lists against concurrent mutations; PineProcess._write drains and survives bad messages."""
    from modules.chart.backend.pine.process import PineProcess

    async def main():
        engine = PineEngine(tmp_path / "logs")
        bars_col = {"time": [1, 2], "closeTime": [2, 3], "open": [10.0, 11.0],
                    "high": [12.0, 13.0], "low": [9.0, 10.0], "close": [11.0, 12.0], "volume": [5.0, 6.0]}
        engine.set_series("s1", {"ticker": "BTC"}, bars_col, None)
        snap = engine.series_message("s1")
        # Mutate live feed via bar() after taking snapshot -> snapshot lists MUST remain untouched.
        engine.bar("s1", {"time": 3, "closeTime": 4, "open": 12.0, "high": 14.0, "low": 11.0, "close": 13.0, "volume": 7.0}, True)
        assert snap["bars"]["time"] == [1, 2]
        assert engine.feeds["s1"]["bars"]["time"] == [1, 2, 3]

        # PineProcess._write calls drain() and survives a non-serializable message without killing the writer loop.
        written: list[bytes] = []
        drained = 0

        class _FakeStdin:
            def is_closing(self) -> bool:
                return False

            def write(self, data: bytes) -> None:
                written.append(data)

            async def drain(self) -> None:
                nonlocal drained
                drained += 1

        proc = PineProcess((), tmp_path / "p.log", tmp_path / "feeds", tmp_path / "pyc", lambda _m: None, lambda: None)
        proc.process = SimpleNamespace(stdin=_FakeStdin())
        writer = asyncio.create_task(proc._write())
        proc.send({"op": "bad", "obj": object()})  # fails orjson serialization
        proc.send({"op": "ping", "v": 1})
        proc._outbox.put_nowait(None)
        await writer
        assert len(written) == 1
        assert b'"ping"' in written[0]
        assert drained == 1

    asyncio.run(main())


def test_pine_set_series_drops_stale_scoped_secondaries_before_restart(tmp_path):
    """Sliding a historical/replay chart cancels old scoped supplies and emits feed_drop BEFORE series/start."""
    async def main():
        engine = PineEngine(tmp_path / "logs")
        sent: list[dict] = []
        cancelled: list[tuple[str, int | None, int | None]] = []

        def fake_supply_scoped(scope, symbol, tf, start, end):
            return lambda: cancelled.append((scope, start, end))

        engine.supply_scoped = fake_supply_scoped

        class _FakeWorker:
            def __init__(self):
                self.series = {"s1@c1"}
                self.secondaries = {("s1@c1", "OKX:ETHUSDT", "60")}
                self.instances = {}
                self.active = None
                self.process = SimpleNamespace(send=sent.append)

            def state(self):
                return "ok", None

            def start(self, inst):
                sent.append({"op": "start", "id": inst.id})

        worker = _FakeWorker()
        inst = SimpleNamespace(id="i1", key="s1@c1", needs={("s1@c1", "OKX:ETHUSDT", "60")})
        worker.instances["i1"] = inst
        engine.workers[((), 0)] = worker

        b1 = {"time": [1000, 2000], "closeTime": [2000, 3000], "open": [1.0, 2.0],
              "high": [2.0, 3.0], "low": [0.5, 1.5], "close": [1.5, 2.5], "volume": [10.0, 10.0]}
        engine.set_series("s1@c1", {"ticker": "BTC"}, b1, None, historical=True)
        engine.supplies[("s1@c1", "OKX:ETHUSDT", "60")] = (fake_supply_scoped("s1@c1", "OKX:ETHUSDT", "60", 1000, 3000), 1000, 3000)
        sent.clear()

        # Slide window to new bounds [5000, 7000] on the same chart key -> MUST emit feed_drop BEFORE series & start.
        b2 = {"time": [5000, 6000], "closeTime": [6000, 7000], "open": [3.0, 4.0],
              "high": [4.0, 5.0], "low": [2.5, 3.5], "close": [3.5, 4.5], "volume": [10.0, 10.0]}
        engine.set_series("s1@c1", {"ticker": "BTC"}, b2, None, historical=True)
        ops = [m["op"] for m in sent]
        assert ops == ["feed_drop", "series", "start"]
        assert sent[0]["scope"] == "s1@c1"
        assert ("s1@c1", "OKX:ETHUSDT", "60") not in worker.secondaries
        assert ("s1@c1", 1000, 3000) in cancelled

    asyncio.run(main())


def test_projected_feed_trims_cleanly_on_base_left_trim():
    """ProjectedFeed re-seeds when its base feed left-trims at the resident cap."""
    from modules.chart.backend.feeds import Feed, Hub, ProjectedFeed

    async def main():
        market = FakeMarket()
        rows = make_rows(12, start_ms=BASE_TS)
        m = Market(None)
        m.client = None
        hub = Hub(market)
        raw = Feed(hub, "s-ha", BTC, series_of(BTC, "1m"), None, cap=5, skip_subscribe=True)
        raw.columns = {
            name: [r[name] for r in rows[:5]]
            for name in ("time", "closeTime", "open", "high", "low", "close", "volume")
        }
        raw.ready.set()
        raw.whole.set()

        proj = ProjectedFeed(hub, "s-ha|ha", raw, "heikin_ashi", {"boxSize": None, "source": "close", "reversalBoxes": 3, "lineCount": 3, "rangeTicks": None})
        await proj.open()
        assert len(proj.columns["time"]) == 5

        replaced_events = 0

        class _Listener:
            def on_replaced(self, _f):
                nonlocal replaced_events
                replaced_events += 1

            def on_spliced(self, _f, _s):
                pass

            def on_status(self, _f):
                pass

            def on_format(self, _f):
                pass

        proj.listeners.append(_Listener())
        # Append 2 bars to cap=5 base -> base left-trims, ProjectedFeed MUST re-seed and stay at length 5!
        raw.append_columns({
            name: [r[name] for r in rows[5:7]]
            for name in ("time", "closeTime", "open", "high", "low", "close", "volume")
        })
        assert len(raw.columns["time"]) == 5
        assert len(proj.columns["time"]) == 5
        assert replaced_events == 1

    asyncio.run(main())


def test_avwap_cache_monotonic_revision_and_skip_has_gap():
    """AvwapPrefixCache never wipes higher revisions on stale revision_hint=0 and never caches hasGap=True."""
    async def main():
        cache = avwap.AvwapPrefixCache()
        sample = {"cumPV": 100.0, "cumV": 10.0, "missingVolumeCount": 0, "hasGap": False, "barCount": 5}
        cache.put("s1", 5, 1000, 2000, "candles", sample)
        # Stale revision_hint=0 (e.g., ReplayFeed or unrefreshed raw.revision) MUST NOT wipe rev 5!
        cache.invalidate_if_changed("s1", 0)
        assert cache.current_revision("s1") == 5
        assert cache.get("s1", 5, 1000, 2000, "candles") == sample
        # Higher revision DOES invalidate old entries.
        cache.invalidate_if_changed("s1", 6)
        assert cache.get("s1", 6, 1000, 2000, "candles") is None

        # compute_avwap_prefix must NOT cache partial hasGap=True results.
        class _GapMarket:
            calls = 0

            async def newer(self, _inst, _ser, _start, _end, _limit, *, fill="await"):
                self.calls += 1
                return {
                    "columns": {"time": [], "closeTime": [], "open": [], "high": [], "low": [], "close": [], "volume": []},
                    "gaps": [{"start": str(1000 * 1_000_000), "end": str(2000 * 1_000_000), "reason": "unavailable"}],
                    "fill": {"state": "failed", "problem": {"code": "unavailable"}},
                    "revision": 6,
                }

        gm = _GapMarket()
        out = await avwap.compute_avwap_prefix(
            gm, BTC, series_of(BTC, "1m"), 1000, 2000, revision_hint=6, cache=cache,
        )
        assert out["hasGap"] is True
        assert cache.get("s1", 6, 1000, 2000, "candles") is None

    asyncio.run(main())


def test_native_derived_far_backward_jump_and_ensure_replay_range():
    """NativeDerived restarts on a far backward window jump and extends stored points from the window start."""
    from modules.chart.backend.derived_native import NativeDerivedInstance

    async def main():
        d_feed = SimpleNamespace(
            key="s-d",
            instrument=BTC,
            columns={"time": [10_000, 20_000], "closeTime": [15_000, 25_000]},
            projected=False,
            forming=None,
            ready=asyncio.Event(),
            listeners=[],
        )
        d_feed.ready.set()
        d_feed.raw = SimpleNamespace(instrument=BTC, has_more_after=True, _historical=True, replay=False)
        seen_starts: list[int] = []

        class _RecMarket:
            async def newer(self, _inst, _ser, start_ms, _end_ms, _limit):
                seen_starts.append(start_ms)
                return {"columns": {"time": [], "value": []}}

        inst = NativeDerivedInstance(
            SimpleNamespace(market=_RecMarket()),
            ("s-d", "p:m", "{}"),
            d_feed,
            {"source": "derived", "id": "p:m"},
            {},
        )
        inst._is_historical_mode = True
        inst._stored_times = [500_000, 600_000]
        inst._loaded_end_ms = 600_000
        calls: list[int] = []
        inst.restart = lambda: calls.append(1)  # type: ignore[method-assign]
        inst.on_replaced(d_feed)
        assert len(calls) == 1

        inst._stored_times = []
        inst._loaded_end_ms = None
        inst._sub_instrument = BTC
        inst._sub_series = series_of(BTC, "1m")
        await inst.ensure_replay_range(30_000)
        assert seen_starts == [10_000]

    asyncio.run(main())


def test_pine_replay_scope_fallback_and_full_buffer_end_bound(tmp_path):
    """Unscoped engine.supply emits empty scope for replay series (no deadlock); scoped ReplayLink passes raw.all end."""
    from modules.chart.backend.feeds import Feed, Hub
    from modules.chart.backend.pine.indicators import PineLink
    from modules.chart.backend.replay import ReplayFeed

    async def main():
        rows = make_rows(20, start_ms=BASE_TS)
        cols = {k: [r[k] for r in rows] for k in ("time", "closeTime", "open", "high", "low", "close", "volume")}
        syminfo = {"prefix": "OKX", "description": "BTC/USDT", "ticker": "BTC/USDT",
                   "currency": "USDT", "basecurrency": "BTC", "period": "1", "type": "crypto",
                   "timezone": "UTC", "mintick": 0.01, "pricescale": 100}

        # 1. Legacy unscoped engine.supply (set either before or after set_series) emits scope == "".
        engine_before = PineEngine(tmp_path / "logs_before")
        engine_before.supply = lambda _sym, _tf, _start: (lambda: None)
        engine_before.set_series("replay:a", syminfo, cols, None, replay=True)
        assert engine_before.feeds["replay:a"]["scope"] == ""
        assert engine_before.series_message("replay:a")["scope"] == ""

        engine_after = PineEngine(tmp_path / "logs_after")
        engine_after.set_series("replay:b", syminfo, cols, None, replay=True)
        engine_after.supply = lambda _sym, _tf, _start: (lambda: None)
        assert engine_after.series_message("replay:b")["scope"] == ""

        # 2. Scoped Replay via PineLink keeps scope == replay_feed.key and passes raw.all closeTime[-1] as end.
        engine_scoped = PineEngine(tmp_path / "logs_scoped")
        recorded: list[tuple[str, str, str, int | None, int | None]] = []
        engine_scoped.supply_scoped = lambda sc, sym, tf, st, en: (recorded.append((sc, sym, tf, st, en)) or (lambda: None))

        hub = Hub(FakeMarket())
        base = Feed(hub, "s-base", BTC, series_of(BTC, "1m"), None, skip_subscribe=True)
        base.columns = {k: [r[k] for r in rows] for k in cols}
        base.syminfo = syminfo
        base.ready.set()
        base.whole.set()
        rfeed = ReplayFeed(base, rows[9]["time"])
        link = PineLink(rfeed, engine_scoped)
        link.flush_pending()  # main coalesces replaces to the next loop turn; attaching flushes them
        try:
            assert engine_scoped.feeds[rfeed.key]["scope"] == rfeed.key
            assert engine_scoped.feeds[rfeed.key]["end"] == rows[-1]["closeTime"]
            dummy_worker = SimpleNamespace(secondaries=set(), state=lambda: ("down", "stub"))
            inst = SimpleNamespace(key=rfeed.key, needs=set())
            engine_scoped.need(dummy_worker, (rfeed.key, "OKX:ETH/USDT", "60"), inst)
            assert recorded == [(rfeed.key, "OKX:ETH/USDT", "60", rows[0]["time"], rows[-1]["closeTime"])]
        finally:
            link.close()
            await engine_scoped.close()
            await engine_before.close()
            await engine_after.close()

    asyncio.run(main())
