"""Chart's settings the panel follows: the wheel zoom speed in the workspace snapshot, sent on change, dropped on close."""
import asyncio

from modules.chart.backend import entry
from modules.chart.backend.app import ChartApp
from modules.chart.backend.wire import ChartSettings
from tests.unit.chart.fake_market import FakeMarket


def test_chart_settings_are_in_the_snapshot_sent_on_change_and_dropped_with_the_workspace(tmp_path):
    async def main():
        market = FakeMarket()
        app = ChartApp(market, tmp_path / "data", tmp_path / "indicators")
        assert app.snapshot("w1")["chartSettings"] == ChartSettings().model_dump()

        await app.read_chart_settings("w1")
        assert app.snapshot("w1")["chartSettings"] == {"wheelZoom": 0.7}

        stream = app.workspaces.subscribe("w1")
        assert (await anext(stream))["chartSettings"] == {"wheelZoom": 0.7}
        market.settings["wheelZoomSensitivity"] = 1.5
        await app.chart_settings_changed("global")
        assert await anext(stream) == {"type": "chart_settings", "value": {"wheelZoom": 1.5}}

        # The platform stores what a writer sent; snapshots and the stream carry the declared 0.1 to 3.0 range only.
        market.settings["wheelZoomSensitivity"] = 5.0
        assert (await app.read_chart_settings("w1"))["wheelZoom"] == 3.0
        market.settings["wheelZoomSensitivity"] = 0.01
        assert (await app.read_chart_settings("w1"))["wheelZoom"] == 0.1

        app.workspace_closed("w1")
        assert app.settings == {}
        await app.close()

    asyncio.run(main())


def test_an_open_workspace_hears_its_chart_settings_once_the_read_finishes(tmp_path):
    async def main():
        market = FakeMarket()
        market.settings["wheelZoomSensitivity"] = 2.5
        app = ChartApp(market, tmp_path / "data", tmp_path / "indicators")
        app.store.put_object("seeded", {"id": "w1"}, "w1")
        stream = app.workspaces.subscribe("w1")
        snapshot = await anext(stream)
        assert snapshot["chartSettings"] == ChartSettings().model_dump()  # before the read

        app.workspace_opened("w1")
        for _ in range(500):
            if "w1" not in app.opening:
                break
            await asyncio.sleep(0.01)
        assert "w1" not in app.opening
        heard = [await anext(stream)]
        assert heard == [{"type": "chart_settings", "value": {"wheelZoom": 2.5}}]
        await app.close()

    asyncio.run(main())


def test_a_chart_setting_change_reaches_every_open_workspace(tmp_path, monkeypatch):
    async def main():
        market = FakeMarket()
        app = ChartApp(market, tmp_path / "data", tmp_path / "indicators")
        monkeypatch.setattr(entry, "app", app)
        for workspace in ("w1", "w2"):
            await app.read_alert_defaults(workspace)
            await app.read_chart_settings(workspace)
        first, second = app.workspaces.subscribe("w1"), app.workspaces.subscribe("w2")
        await anext(first), await anext(second)

        market.settings["alertPopup"] = False
        market.settings["wheelZoomSensitivity"] = 2.0

        async def changes():
            yield {"module": "chart", "workspaceId": "global"}

        await entry._follow_settings(changes())
        expected_defaults = {"type": "alert_defaults", "value": {"toast": False, "sound": True}}
        expected_settings = {"type": "chart_settings", "value": {"wheelZoom": 2.0}}
        for stream in (first, second):
            assert await anext(stream) == expected_defaults
            assert await anext(stream) == expected_settings
        assert app.snapshot("w2")["chartSettings"] == {"wheelZoom": 2.0}
        await app.close()

    asyncio.run(main())
