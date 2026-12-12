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
    # Phase 2A: the incremental window items and the sliced replaces (protocol 8.1-8.3).
    "bars_window_12.json": BARS_ITEM | {"priceFormat", "hasMoreBefore", "hasMoreAfter", "limitReached"},
    "prepend_page.json": BARS_ITEM | {"priceFormat", "hasMoreBefore", "hasMoreAfter", "limitReached", "dropAfter"},
    "append_with_drop.json": BARS_ITEM | {"dropBefore"},
    "indicator_slice.json": {"type", "instanceId", "op", "replay", "time", "colors", "values",
                             "meta", "behindChart", "noScale", "barIndexOffset"},
    "comparison_slice.json": {"type", "comparisonId", "op", "time", "value", "priceFormat"},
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


def test_prepend_page_carries_only_the_new_older_rows(built) -> None:
    """The prepend item names the new page and nothing else: the window behind it is already on the
    stream, so a whole-window re-send (windowRows, a replace's rows) is exactly what 2A removed."""
    item = built["prepend_page.json"]
    window = built["bars_replace.json"]
    step = stream_fixtures.STEP_MS
    assert len(item["time"]) == stream_fixtures.PREPEND_STEP_COUNT == 2
    assert item["time"][-1] + step == window["time"][0]  # the page ends right before the six rows
    assert "windowRows" not in item and "start" not in item and "partial" not in item
    assert item["dropAfter"] == 0 and item["hasMoreBefore"] is True and item["hasMoreAfter"] is False
    assert item["priceFormat"] == stream_fixtures.PRICE_FORMAT  # this step changed the format


def test_prepend_carries_its_price_format_only_when_it_changed(built) -> None:
    """The frozen page is the changed-format case; an unchanged format adds no field to the item."""
    frozen = built["prepend_page.json"]
    older = stream_fixtures._bars_at(stream_fixtures.PREPEND_TIMES, first_open=99.0)
    window = {name: older[name] + stream_fixtures._main_columns()[name] for name in
              ("time", "closeTime", "open", "high", "low", "close", "volume")}
    feed = stream_fixtures._feed(window)
    flow = stream_fixtures._flow(feed)
    flow.sent_price_format = dict(stream_fixtures.PRICE_FORMAT)  # the stream already carries this format
    flow.on_prepended(feed, len(stream_fixtures.PREPEND_TIMES), 0)
    assert stream_fixtures._sent(flow) == {key: value for key, value in frozen.items() if key != "priceFormat"}


def test_append_with_drop_names_the_rows_and_the_oldest_rows_it_evicted(built) -> None:
    """An append at the resident budget carries the new rows and dropBefore: the frontend drops
    that many oldest rows and appends, instead of learning it from a whole-window replace."""
    item = built["append_with_drop.json"]
    rows = stream_fixtures._main_columns()
    assert item["op"] == "append" and item["dropBefore"] == 2
    assert item["time"] == rows["time"][6:8]
    assert item["close"] == rows["close"][6:8]
    # Nothing evicted means no field: the frozen pre-2A append fixture stays byte-identical.
    assert "dropBefore" not in built["bars_append.json"] and "dropBefore" not in built["bars_splice.json"]


def test_slice_fixtures_cover_the_middle_of_their_window(built) -> None:
    """Both replaces carry a middle slice: rows [1, 11) of the twelve-bar window, no new field, and
    the indicator's barIndexOffset moved by the one leading row the slice dropped (2A alignment)."""
    window = built["bars_window_12.json"]
    for name in ("indicator_slice.json", "comparison_slice.json"):
        item = built[name]
        assert item["time"] == window["time"][1:-1]
        assert len(item["time"]) == stream_fixtures.SLICE_WINDOW - 2
        assert item["time"][0] > window["time"][0]  # a gap on the old side
        assert item["time"][-1] < window["time"][-1]  # ... and on the new side
    indicator = built["indicator_slice.json"]
    assert indicator["barIndexOffset"] == 1  # engine 0 + the leading row sliced away
    assert len(indicator["values"]["fast"]) == len(indicator["time"])
    assert len(indicator["colors"]["slow"]) == len(indicator["time"])
    # No new alignment field: the item's own time array is what tells the reader its rows.
    assert set(indicator) == set(EXPECTED_KEYS["indicator_slice.json"])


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
