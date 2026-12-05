"""Market's data channel: the declared setting, the endpoints each channel resolves, and applying a change live."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from modules.market.backend import entry, network
from modules.market.backend.app import Market
from modules.market.backend.sources.crypto import CryptoSource


@pytest.fixture(autouse=True)
def default_channel():
    """Every test starts and ends on the declared default, so the module-wide channel cannot leak."""
    network.set_channel("china")
    yield
    network.set_channel("china")


def run(coro):
    return asyncio.run(coro)


def test_the_setting_is_declared_global_only_and_defaults_to_the_china_channel():
    spec = entry.module.settings["dataChannel"]
    assert spec.default == "china"
    assert spec.global_only
    assert spec.group == "Data"
    assert spec.options == {"china": "China (mainland-accessible mirrors)",
                            "international": "International (direct)"}


def test_a_choice_outside_the_two_channels_is_the_default():
    assert network.set_channel("international") == "international"
    assert network.set_channel("mars") == "china"
    assert network.channel() == "china"


def test_binance_endpoints_follow_the_channel():
    network.set_channel("china")
    assert network.binance_spot_rest() == "https://data-api.binance.vision/api/v3"
    assert network.binance_spot_ws() == "wss://data-stream.binance.vision/ws"
    assert network.binance_spot_stream() == "wss://data-stream.binance.vision/stream"
    assert network.binance_futures_catalog() == {"fapiPublic": "https://www.binance.com/fapi/v1",
                                                 "dapiPublic": "https://www.binance.com/dapi/v1"}
    network.set_channel("international")
    assert network.binance_spot_rest() == "https://api.binance.com/api/v3"
    assert network.binance_spot_ws() == "wss://stream.binance.com:9443/ws"
    assert network.binance_spot_stream() == "wss://stream.binance.com:9443/stream"
    assert network.binance_futures_catalog() == {"fapiPublic": "https://fapi.binance.com/fapi/v1",
                                                 "dapiPublic": "https://dapi.binance.com/dapi/v1"}
    # The table itself is never handed out, so a client's update cannot change it.
    assert network.binance_futures_catalog() is not network.BINANCE_FUTURES_CATALOG["international"]


def test_reachability_probes_follow_the_channel():
    assert "https://data-api.binance.vision/api/v3/ping" in network.Reachability().probes
    network.set_channel("international")
    assert "https://api.binance.com/api/v3/ping" in network.Reachability().probes


def test_ccxt_clients_use_the_channels_spot_and_futures_endpoints():
    async def scenario():
        for channel, rest, spot_ws in (
                ("china", "https://data-api.binance.vision/api/v3", "wss://data-stream.binance.vision/ws"),
                ("international", "https://api.binance.com/api/v3", "wss://stream.binance.com:9443/ws")):
            network.set_channel(channel)
            for options in ({}, {"sync": True}, {"pro": True}):
                client = network.ccxt_client("binance", **options)
                try:
                    assert client.urls["api"]["public"] == rest
                    if options.get("pro"):
                        assert client.urls["api"]["ws"]["spot"] == spot_ws
                        assert client.is_spot_url(SimpleNamespace(url=spot_ws))
                finally:
                    closed = client.close()
                    if asyncio.iscoroutine(closed):
                        await closed
        network.set_channel("china")

    run(scenario())


def test_a_binance_spot_pool_follows_the_channel_unless_a_test_overrides_the_url():
    source = CryptoSource(SimpleNamespace(egress=None))
    network.set_channel("china")
    assert source.live_url("binance:spot") == "wss://data-stream.binance.vision/stream"
    network.set_channel("international")
    assert source.live_url("binance:spot") == "wss://stream.binance.com:9443/stream"
    # OKX has no regional mirror: the same endpoint either way.
    assert source.live_url("okx:public") == "wss://ws.okx.com/ws/v5/public"
    # The recorded live tests point this at a local service; an explicit override always wins.
    source.urls = {**CryptoSource.urls, "binance:spot": "ws://127.0.0.1:9/stream"}
    assert source.live_url("binance:spot") == "ws://127.0.0.1:9/stream"


def fake_ctx(value: str) -> SimpleNamespace:
    platform = SimpleNamespace(setting=AsyncMock(return_value=value))
    return SimpleNamespace(platform=platform)


def test_an_unreadable_setting_keeps_the_declared_default():
    async def scenario():
        from talyx_sdk import ContractError

        ctx = SimpleNamespace(platform=SimpleNamespace(
            setting=AsyncMock(side_effect=ContractError("invalid_input", "no such setting"))))
        assert await entry.apply_data_channel(ctx) == "china"
        assert network.channel() == "china"

    run(scenario())


def test_apply_data_channel_reads_the_global_setting():
    async def scenario():
        ctx = fake_ctx("china")
        assert await entry.apply_data_channel(ctx) == "china"
        assert network.channel() == "china"
        ctx.platform.setting.assert_awaited_once_with("dataChannel", workspace="global")

    run(scenario())


def test_a_settings_change_applies_the_channel_and_moves_the_connections():
    async def changes(*items):
        for item in items:
            yield item

    async def scenario():
        ctx = fake_ctx("china")
        market = SimpleNamespace(ctx=ctx, channel_changed=AsyncMock())
        await entry.follow_settings(market, changes(
            {"module": "chart", "workspaceId": "global", "keys": ["wheelZoomSensitivity"]},
            {"module": "market", "workspaceId": "global", "keys": ["dataChannel"]}))
        # Only Market's data channel change is acted on.
        assert ctx.platform.setting.await_count == 1
        assert network.channel() == "china"
        market.channel_changed.assert_awaited_once()

    run(scenario())


def test_a_channel_change_rebuilds_ccxt_clients_and_moves_the_probes(tmp_path):
    async def scenario():
        market = Market(None, tmp_path)
        try:
            source = market.registry.entry("binance").source
            before = source.client("binance")
            assert before.urls["api"]["public"] == "https://data-api.binance.vision/api/v3"
            probes = market.egress.reachability
            assert "https://data-api.binance.vision/api/v3/ping" in probes.probes
            network.set_channel("international")
            await market.channel_changed()
            after = source.client("binance")
            assert after is not before
            assert after.urls["api"]["public"] == "https://api.binance.com/api/v3"
            # The reachability probes name the channel's endpoints too.
            assert market.egress.reachability is not probes
            assert "https://api.binance.com/api/v3/ping" in market.egress.reachability.probes
        finally:
            network.set_channel("china")
            await market.close()

    run(scenario())
