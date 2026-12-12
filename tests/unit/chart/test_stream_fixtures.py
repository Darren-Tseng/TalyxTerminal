"""The chart stream's golden fixtures are what the backend builders still produce.

The stream items are a hand-mirrored protocol: modules/chart/backend/flows.py and streams.py on one
side, modules/chart/frontend/wire.ts on the other. This test regenerates every item with the real
builders and compares it with the committed file under tests/fixtures/chart/stream/; an added,
removed or renamed field fails here, so a protocol change has to update the fixture (and the
frontend test that consumes it) in the same commit.

Regenerate after an intentional change:

    python -m tests.unit.chart.stream_fixtures --write
"""
import json

import pytest

from tests.unit.chart import stream_fixtures

REGENERATE = "python -m tests.unit.chart.stream_fixtures --write"

OHLCV = {"time", "closeTime", "open", "high", "low", "close", "volume"}
BARS_ITEM = {"type", "op", "replay"} | OHLCV

# The explicit field set of every fixture: what the frontend's wire.ts must be able to read. The
# list is deliberately spelled out here rather than derived from the builders, so ADDING a field
# fails this test too and forces the fixture and wire.ts to be updated together.
EXPECTED_KEYS = {
    "bars_replace.json": BARS_ITEM | {"priceFormat", "hasMoreBefore", "hasMoreAfter", "limitReached"},
    "bars_append.json": BARS_ITEM,
    "bars_splice.json": BARS_ITEM | {"start"},
    "bars_replace_split.json": {"frameBudget", "pieces"},
    "indicator_replace.json": {"type", "instanceId", "op", "replay", "time", "colors", "values",
                               "meta", "behindChart", "noScale", "barIndexOffset"},
    "indicator_append.json": {"type", "instanceId", "op", "replay", "time", "colors", "values",
                              "barIndexOffset"},
    "indicator_update.json": {"type", "instanceId", "op", "replay", "time", "colors", "values",
                              "barIndexOffset"},
    "comparison_replace.json": {"type", "comparisonId", "op", "time", "value", "priceFormat"},
    "comparison_append.json": {"type", "comparisonId", "op", "time", "value"},
    "comparison_update.json": {"type", "comparisonId", "op", "time", "value"},
    "update.json": {"type", "replay", "bar"},
}

# flows' update item carries the feed's forming row verbatim, and bars.row also has the orderflow
# columns; wire.ts types only the seven OHLCV ones (the extras are ignored by ChartFeed).
UPDATE_BAR_KEYS = OHLCV | {"buyVolume", "sellVolume", "delta"}


@pytest.fixture(scope="module")
def built() -> dict:
    return stream_fixtures.build_all()


def fixture_path(name: str):
    return stream_fixtures.FIXTURES / name


def test_the_builder_and_the_checked_fixtures_list_the_same_names(built) -> None:
    assert set(built) == set(EXPECTED_KEYS), "a fixture was added to the builder or to EXPECTED_KEYS only"
    on_disk = {path.name for path in stream_fixtures.FIXTURES.glob("*.json")}
    missing = set(built) - on_disk
    assert not missing, (
        f"missing fixtures: {sorted(missing)}\n"
        f"Regenerate them with: {REGENERATE}"
    )
    assert not on_disk - set(built), (
        f"fixtures no builder produces any more: {sorted(on_disk - set(built))}"
    )


@pytest.mark.parametrize("name", tuple(EXPECTED_KEYS))
def test_fixture_matches_the_backend(name: str, built) -> None:
    path = fixture_path(name)
    if not path.exists():
        pytest.fail(
            f"{path} is missing.\nRegenerate the chart stream fixtures with: {REGENERATE}"
        )
    on_disk = json.loads(path.read_text(encoding="utf-8"))
    assert on_disk == built[name], (
        f"{name} is stale: the backend builders no longer produce it. If the change is intentional, "
        f"regenerate with: {REGENERATE}"
    )
    assert set(on_disk) == EXPECTED_KEYS[name], (
        f"{name} has the field set {sorted(set(on_disk))}, expected {sorted(EXPECTED_KEYS[name])}; "
        f"update the fixture and modules/chart/frontend/wire.ts together"
    )
    if name == "update.json":
        assert set(on_disk["bar"]) == UPDATE_BAR_KEYS


@pytest.mark.parametrize("name", tuple(EXPECTED_KEYS))
def test_fixture_bytes_are_canonical(name: str, built) -> None:
    """The file is exactly json.dumps(indent=2, sort_keys=True) plus a newline: a stable diff."""
    path = fixture_path(name)
    if not path.exists():
        pytest.fail(
            f"{path} is missing.\nRegenerate the chart stream fixtures with: {REGENERATE}"
        )
    text = path.read_text(encoding="utf-8")
    assert text == stream_fixtures.render(built[name]), (
        f"{name} is not in the canonical format (2-space indent, sorted keys, trailing newline); "
        f"regenerate with: {REGENERATE}"
    )
    assert json.loads(text) == built[name]  # the bytes round-trip to the regenerated item


def test_split_replace_pieces_reassemble_the_whole_item(built) -> None:
    split = built["bars_replace_split.json"]
    pieces = split["pieces"]
    whole = built["bars_replace.json"]
    assert set(split) == {"frameBudget", "pieces"}
    assert split["frameBudget"] == stream_fixtures.SPLIT_FRAME_BUDGET
    assert len(pieces) > 1, "the split fixture must hold several pieces"
    assert [piece["op"] for piece in pieces] == ["replace"] + ["append"] * (len(pieces) - 1)
    assert set(pieces[0]) == EXPECTED_KEYS["bars_replace.json"] | {"windowRows"}
    for piece in pieces[1:]:
        assert set(piece) == EXPECTED_KEYS["bars_append.json"]
    # The emitter (streams.split, not flows.bars_item) records the unsplit window size on the first piece.
    assert pieces[0]["windowRows"] == len(whole["time"])
    joined = dict(pieces[0])
    joined.pop("windowRows")
    for piece in pieces[1:]:
        for key, value in piece.items():
            if isinstance(value, list):
                joined[key] = joined[key] + value
    assert joined == whole


def test_fixtures_stay_small() -> None:
    total = sum(path.stat().st_size for path in stream_fixtures.FIXTURES.glob("*.json"))
    assert total < 100_000, f"the golden fixtures grew to {total} bytes; keep them small and readable"
