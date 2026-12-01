"""The brush draws freehand and the old straight-line gesture kept as its own tool: Chart's tool vocabulary and the
frontend registry agreeing."""
from __future__ import annotations

from pathlib import Path

import pytest
from pydantic import ValidationError

from modules.chart.backend.document import TOOLS, Drawing

REGISTRY = Path(__file__).resolve().parents[3] / "modules" / "chart" / "frontend" / "drawings" / "registry.ts"


def points(count: int) -> list[dict]:
    return [{"time": index * 60_000, "price": 100.0 + index} for index in range(count)]


def test_the_brush_keeps_the_whole_path_and_the_line_brush_keeps_the_old_two_point_gesture():
    assert TOOLS["brush"] == (2, "minimum", "none")
    assert TOOLS["line_brush"] == (2, "exact", "none")


def test_a_freehand_stroke_takes_as_many_points_as_the_pointer_sampled():
    drawing = Drawing(id="brush-1", tool="brush", points=points(500))
    assert len(drawing.points) == 500
    with pytest.raises(ValidationError):
        Drawing(id="brush-2", tool="brush", points=points(1))
    # The document refuses more than 4096 points; that is why the frontend caps a stroke there.
    with pytest.raises(ValidationError):
        Drawing(id="brush-3", tool="brush", points=points(4097))


def test_the_line_brush_is_exactly_two_points_without_text():
    assert Drawing(id="line-1", tool="line_brush", points=points(2)).points[1].price == 101.0
    with pytest.raises(ValidationError):
        Drawing(id="line-2", tool="line_brush", points=points(3))
    with pytest.raises(ValidationError):
        Drawing(id="line-3", tool="line_brush", points=points(2), text="note")


def test_the_frontend_registry_declares_the_line_brush_as_a_step_tool():
    source = REGISTRY.read_text(encoding="utf-8")
    block = source.split("OVERLAY_TOOL_REGISTRY = [", 1)[1].split("] as const", 1)[0]
    line = next(row for row in block.splitlines() if 'id: "line_brush"' in row)
    assert 'points: exact(2)' in line
    assert 'interaction: "step"' in line
