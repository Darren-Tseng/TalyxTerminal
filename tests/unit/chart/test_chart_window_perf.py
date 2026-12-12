"""The chart-window perf harness measures the shapes it claims, and its report round-trips as JSON.

Small window, no Market, no network, and nothing written under output/: the report goes to tmp_path.
"""
from __future__ import annotations

import json

import pytest

from modules.chart.backend.streams import split
from scripts.perf_chart_window import (
    COLUMN_NAMES,
    SCHEMA,
    SCHEMA_VERSION,
    build_document,
    build_window,
    dump,
    encode_cost,
    indicator_item,
    make_parameters,
    measure_window,
    phase2a_cost,
    replace_item,
    t2_rows,
    window_checks,
)

RESIDENT, PAGE = 2_000, 200


@pytest.fixture(scope="module")
def window():
    return build_window(RESIDENT, PAGE)


def test_window_is_a_real_feed_with_ascending_synthetic_bars(window):
    checks = window_checks(window)
    assert checks["residentRows"] == RESIDENT
    assert checks["columnCount"] == len(COLUMN_NAMES) == 7
    assert checks["equalColumnLengths"] is True
    assert checks["timesStrictlyAscending"] is True
    assert checks["ohlcSane"] is True
    assert checks["feedWhole"] is True


def test_bars_replace_rounds_through_the_real_split(window):
    item = replace_item(window.feed)
    assert item["type"] == "bars" and item["op"] == "replace"
    assert "partial" not in item  # a whole window: no filling flag on the item
    measured = encode_cost(item, runs=3)
    pieces = split(item)
    assert measured["bytes"] > 0
    assert len(pieces) >= 1
    assert measured["frames"] == len(pieces)
    assert measured["piecesBytes"] >= measured["bytes"]
    assert measured["rows"] == RESIDENT


def test_indicator_replace_has_the_binding_shape(window):
    item = indicator_item(window.columns)
    assert item["type"] == "indicator" and item["op"] == "replace"
    assert item["replay"] is False
    assert set(item["values"]) == {"plot0", "plot1"}
    assert set(item["colors"]) == {"plot0", "plot1"}
    assert len(item["time"]) == RESIDENT
    assert len(item["values"]["plot0"]) == len(item["values"]["plot1"]) == RESIDENT
    assert "meta" in item and item["behindChart"] is True and item["noScale"] is False
    measured = encode_cost(item, runs=1)
    assert measured["bytes"] > 0
    assert measured["frames"] == len(split(item)) >= 1


def test_t2_formula():
    assert t2_rows(2_000, 200) == 1_000
    assert t2_rows(2_000, 10_000) == 2_000
    assert t2_rows(100_000, 200) == 1_000
    assert t2_rows(100_000, 10_000) == 50_000
    assert t2_rows(0, 200) == 0


def test_phase2a_page_is_the_real_prepend_plus_slices_and_fits_t1(window):
    cost = phase2a_cost(window, runs=1)
    prepend = cost["prepend"]
    assert prepend["op"] == "prepend" and prepend["rows"] == PAGE
    assert prepend["dropAfter"] == 0
    assert "windowRows" not in prepend and "start" not in prepend  # a prepend page is whole on arrival
    sliced = cost["indicatorSlice"]
    assert sliced["rows"] == sliced["sliceRows"] >= 1
    assert sliced["sliceRows"] <= RESIDENT
    assert cost["indicatorCount"] == 3
    total = cost["total"]
    assert total["bytes"] == prepend["bytes"] + 3 * sliced["bytes"]
    assert total["frames"] == prepend["frames"] + 3 * sliced["frames"]
    assert total["withinT1"] is True
    assert total["everyItemOneFrame"] is True
    assert cost["comparison"]["todayBytes"] > total["bytes"]


def test_report_round_trips_through_json(window, tmp_path):
    measurements = measure_window(window, orjson_runs=1, move_runs=1)
    document = build_document(
        parameters=make_parameters(resident=RESIDENT, page=PAGE, bars_mode="offline", quick=True,
                                   orjson_runs=1, move_runs=1),
        checks=window_checks(window),
        measurements=measurements,
        command_line="pytest tests/unit/chart/test_chart_window_perf.py",
        measured_at="2026-01-01T00:00:00+00:00",
        git={"commit": "test", "dirty": False},
    )
    path = dump(document, tmp_path / "chart_window.json")
    assert path.is_file()
    loaded = json.loads(path.read_text(encoding="utf-8"))
    assert loaded == document  # JSON-native values survive the round trip unchanged
    assert loaded["schema"] == SCHEMA
    assert loaded["schemaVersion"] == SCHEMA_VERSION
    assert loaded["parameters"]["residentBars"] == RESIDENT
    assert loaded["parameters"]["pageBars"] == PAGE
    assert loaded["checks"]["timesStrictlyAscending"] is True
    resident = loaded["measurements"]["residentReplace"]
    assert resident["bytes"] > 0
    assert resident["frames"] == len(split(replace_item(window.feed)))
    page = loaded["measurements"]["pageBackfill"]
    assert page["pageRows"] == PAGE
    assert page["forecastPrependPage"]["forecast"] is True
    assert page["forecastPrependPage"]["rows"] == PAGE
    assert set(loaded["measurements"]) == {"residentReplace", "indicatorReplace", "pageBackfill", "memmove",
                                           "footprint", "t2", "phase2a"}
    assert loaded["measurements"]["t2"]["rows"] == [{"visibleSpan": 200, "rows": 1_000},
                                                    {"visibleSpan": 10_000, "rows": RESIDENT}]
