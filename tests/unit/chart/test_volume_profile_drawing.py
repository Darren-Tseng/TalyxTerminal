"""Volume Profile as a drawing tool: Chart's tool vocabulary, its price-pane rule, and the frontend registry agreeing."""
from __future__ import annotations

import re
from pathlib import Path

import pytest
from pydantic import ValidationError

from modules.chart.backend.document import PRICE_PANE_TOOLS, TOOLS, Drawing

REGISTRY = Path(__file__).resolve().parents[3] / "modules" / "chart" / "frontend" / "drawings" / "registry.ts"


def two_points() -> list[dict]:
    return [{"time": 0, "price": 100.0}, {"time": 60_000, "price": 105.0}]


def test_volume_profile_is_a_two_point_drawing_tool_in_the_price_pane():
    assert TOOLS["volume_profile"] == (2, "exact", "none")
    assert "volume_profile" in PRICE_PANE_TOOLS

    drawing = Drawing(id="vp-1", tool="volume_profile", points=two_points(), settings={
        "volumeProfileBins": 24, "volumeProfileValueArea": 70, "volumeProfileColor": "#2962ff",
        "volumeProfileOpacity": 0.4, "volumeProfilePocColor": "#f23645"})
    assert drawing.paneId == "price"
    assert drawing.settings["volumeProfileBins"] == 24


def test_volume_profile_needs_exactly_two_points_no_text_and_the_price_pane():
    with pytest.raises(ValidationError):
        Drawing(id="vp-1", tool="volume_profile", points=two_points()[:1])
    with pytest.raises(ValidationError):
        Drawing(id="vp-1", tool="volume_profile", points=two_points() + [{"time": 120_000, "price": 110.0}])
    with pytest.raises(ValidationError):
        Drawing(id="vp-1", tool="volume_profile", points=two_points(), text="note")
    with pytest.raises(ValidationError):
        Drawing(id="vp-1", tool="volume_profile", points=two_points(), paneId="rsi")


def test_the_frontend_drawing_registry_lists_the_same_tool_ids_as_the_backend():
    source = REGISTRY.read_text(encoding="utf-8")
    block = source.split("OVERLAY_TOOL_REGISTRY = [", 1)[1].split("] as const", 1)[0]
    ids = re.findall(r'id: "([a-z0-9_]+)"', block)
    assert ids and set(ids) == set(TOOLS)
