"""Phase 0 baseline for the chart data window (docs/design/chart-data-window-2.md, WS-24).

Deterministic and offline: builds a resident window of synthetic 1-minute bars, then measures
what one backfill step costs through Chart's private stream today and forecasts the phase 2A
"prepend page only" item. No Market, no network, no async. The feed is the real
``modules.chart.backend.feeds.Feed`` and the items are the real ``flows.bars_item`` output, so
the numbers belong to the backend instead of a re-implementation.

    python -B scripts/perf_chart_window.py --quick
    python -B scripts/perf_chart_window.py --resident 100000 --out output/perf/chart_window_baseline.json

Measured (the JSON's ``measurements`` carry the method of each number):
  * resident bars replace: orjson bytes, bridge frames (``streams.split``), pieces bytes, and
    the median orjson time over 5 runs;
  * one indicator replace in ``flows.IndicatorBinding``'s shape (2 plots of values and colours,
    meta, behindChart, noScale);
  * a 10,000-row older page: today's full-window replace against the phase 2A prepend-page
    forecast (new rows + drop counts), same measurements, the forecast flagged in the JSON;
  * memmove: list-slice prepend and append of one page to each of the 7 bar columns (median ms);
  * feed footprint: ``sys.getsizeof`` over the column lists and their items (Python objects,
    not RSS, and not Market's own copy);
  * T2: the most rows the view series may hold, ``min(resident, 5 * visible span)``;
  * phase 2A: the page the stage actually sends — one older page as bars ``prepend`` plus each
    indicator's sliced replace, built with the real emitters (``flows.bars_item``,
    ``flows.visible_slice``), checked against T1 (<= 3 MiB total, every item one frame).

Results go under ``output/perf/`` only (a path elsewhere is refused): the requested file
(default ``output/perf/chart_window_<git short rev>.json``) and ``chart_window_latest.json``.
The report is self-describing (schema version, parameters, method strings) and stable between
runs except for ``measuredAt`` and the timings themselves.
"""
from __future__ import annotations

import argparse
import json
import os
import platform
import shlex
import statistics
import subprocess
import sys
import time
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

import orjson

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from modules.chart.backend.bars import ALL_FIELDS, FIELDS  # noqa: E402
from modules.chart.backend.streams import FRAME_BUDGET, split  # noqa: E402

SCHEMA = "talyx.chart_window_perf/2"
SCHEMA_VERSION = 2
PERF_DIR = ROOT / "output" / "perf"
LATEST_NAME = "chart_window_latest.json"

TIMEFRAME = "1m"
TIME_STEP_MS = 60_000
TIME_START_MS = 1_609_718_400_000  # 2021-01-04T00:00:00Z
START_PRICE = 100.0
SEED = 0x9E37_79B9_7F4A_7C15
MASK64 = 0xFFFF_FFFF_FFFF_FFFF
LCG_MULTIPLIER = 6364136223846793005
LCG_INCREMENT = 1442695040888963407
TWO_POW_53 = 2.0 ** 53

COLUMN_NAMES = tuple(FIELDS)  # the 7 bar columns bars_item sends
ORDERFLOW_COLUMNS = tuple(name for name in ALL_FIELDS if name not in COLUMN_NAMES)

DEFAULT_RESIDENT, DEFAULT_PAGE = 100_000, 10_000
QUICK_RESIDENT, QUICK_PAGE = 20_000, 5_000
VISIBLE_SPANS = (200, 10_000)
ORJSON_RUNS = 5
MOVE_RUNS = 5
INDICATOR_INSTANCE = "perf-indicator"
SLICE_VISIBLE_BARS = 200   # a normal view: the slice is built around this many visible bars
PHASE2A_INDICATORS = 3     # what one chart with three indicators sends per page
T1_BUDGET_BYTES = 3 * 1024 * 1024  # T1: one page, total

FOOTPRINT_METHOD = (
    "sys.getsizeof of each column list, plus sys.getsizeof of each element, plus sys.getsizeof of "
    "the columns dict: CPython object accounting for the 7 bar columns and the 3 None-filled "
    "orderflow columns (what wire_bars.columns leaves when Market sends none). It is not RSS: "
    "allocator overhead, the Feed object and any copies (Market's session, Pine, frontend) are out."
)
MEMMOVE_METHOD = (
    "list slice insertion (col[:0] = page) and list extend of one page per column, all 7 bar "
    "columns, on fresh list copies; the copies are made outside the timed section, which is only "
    "the 7 memmoves (as feeds.Feed.extend does them)."
)
FORECAST_SPEC = (
    "docs/design/chart-data-window-2.md 4.1: a prepend carries only the newly loaded older rows "
    "plus dropAfter (0 here) and the window meta a replace carries; no whole-window re-send."
)


# ------------------------------------------------------------------------------------------------- synthetic bars

def synthetic_columns(count: int, *, first_time: int = TIME_START_MS, first_price: float = START_PRICE,
                      seed: int = SEED) -> dict[str, list]:
    """``count`` closed 1-minute bars in feed units, deterministic from ``seed`` (no random module).

    Times are strictly ascending (step 60,000 ms, closeTime time + step). Prices walk with a
    small mean-reverting step; open is the previous close, high/low bound it, volume is positive.
    """
    state = seed & MASK64
    price = open_price = float(first_price)
    times, close_times, opens, highs, lows, closes, volumes = [], [], [], [], [], [], []
    for index in range(count):
        state = (state * LCG_MULTIPLIER + LCG_INCREMENT) & MASK64
        drift = ((state >> 11) / TWO_POW_53 - 0.5) * 0.30
        price = round(max(0.01, price + drift + (first_price - price) * 0.002), 2)
        state = (state * LCG_MULTIPLIER + LCG_INCREMENT) & MASK64
        high_extra = 0.01 * (1 + (state >> 20) % 4)
        state = (state * LCG_MULTIPLIER + LCG_INCREMENT) & MASK64
        low_extra = 0.01 * (1 + (state >> 20) % 4)
        state = (state * LCG_MULTIPLIER + LCG_INCREMENT) & MASK64
        bar_time = first_time + index * TIME_STEP_MS
        times.append(bar_time)
        close_times.append(bar_time + TIME_STEP_MS)
        opens.append(open_price)
        highs.append(max(round(max(open_price, price) + high_extra, 2), open_price, price))
        lows.append(max(0.01, min(round(min(open_price, price) - low_extra, 2), open_price, price)))
        closes.append(price)
        volumes.append(round(250.0 + ((state >> 33) % 75_000) / 10.0, 2))
        open_price = price
    return {"time": times, "closeTime": close_times, "open": opens, "high": highs, "low": lows,
            "close": closes, "volume": volumes}


@dataclass
class Window:
    """A resident window and the older page a backfill step would prepend."""

    resident: int
    page: int
    feed: object  # modules.chart.backend.feeds.Feed, imported lazily (it pulls Market's session layer)
    columns: dict
    page_columns: dict


def build_feed(columns: dict):
    """The real backend Feed holding these columns, so bars_item()/split() read it as they read a live one."""
    from modules.chart.backend.feeds import Feed

    feed = Feed(None, "perf:chart-window", {"symbol": "PERF/USD"},
                {"seriesId": "perf", "timeframe": TIMEFRAME}, None, len(columns["time"]))
    feed.columns = {name: list(values) for name, values in columns.items()}
    for name in ORDERFLOW_COLUMNS:
        feed.columns[name] = [None] * len(columns["time"])
    feed.start = columns["time"][0]
    feed.has_more_before = True
    feed.price_format = {"precision": 2, "minMove": 0.01}
    feed.ready.set()
    feed.whole.set()  # a whole window: a replace then carries no "partial"
    return feed


def build_window(resident: int = DEFAULT_RESIDENT, page: int = DEFAULT_PAGE) -> Window:
    """The resident window plus one ``page`` of older bars ending just before it."""
    if resident < 1 or page < 1:
        raise ValueError("resident and page must be positive")
    columns = synthetic_columns(resident)
    page_columns = synthetic_columns(page, first_time=columns["time"][0] - page * TIME_STEP_MS,
                                     seed=SEED ^ 0xA5A5_A5A5_A5A5_A5A5)
    return Window(resident, page, build_feed(columns), columns, page_columns)


# ------------------------------------------------------------------------------------------------- stream items

def replace_item(feed) -> dict:
    """Today's whole-window bars replace, exactly as flows.bars_item() builds it."""
    from modules.chart.backend.flows import bars_item  # imports the Pine engine stack: keep it lazy

    return bars_item(feed, "replace", 0)


def indicator_item(columns: dict, instance_id: str = INDICATOR_INSTANCE) -> dict:
    """One indicator replace in flow.IndicatorBinding's shape: 2 plots, values + colours, meta, flags."""
    times = columns["time"]
    closes, opens = columns["close"], columns["open"]
    values = {
        "plot0": [round(close, 2) for close in closes],
        "plot1": [round(50.0 + (index % 977) / 97.7, 3) for index in range(len(times))],
    }
    colors = {
        "plot0": ["#26a69a" if close >= opening else "#ef5350" for close, opening in zip(closes, opens)],
        "plot1": ["#787b86"] * len(times),
    }
    meta = [
        {"id": name, "kind": "plot", "title": f"Plot {position}", "style": "line", "color": color,
         "linewidth": 1, "format": "price"}
        for position, (name, color) in enumerate((("plot0", "#26a69a"), ("plot1", "#787b86")), start=1)
    ]
    return {"type": "indicator", "instanceId": instance_id, "op": "replace", "replay": False,
            "time": times, "colors": colors, "values": values, "meta": meta,
            "behindChart": True, "noScale": False}


def prepend_page_item(feed, page_columns: dict, *, drop_after: int = 0) -> dict:
    """Forecast only: the phase 2A prepend (design 4.1), the new older page and no whole-window re-send."""
    item = {"type": "bars", "op": "prepend", "replay": False,
            **{name: page_columns[name] for name in COLUMN_NAMES},
            "priceFormat": feed.price_format,
            "hasMoreBefore": True,
            "hasMoreAfter": False,
            "dropAfter": drop_after,
            "windowRows": len(feed.columns["time"]) + len(page_columns["time"]) - drop_after}
    return item


# ------------------------------------------------------------------------------------------------- measurements

def encode_cost(item: dict, *, runs: int = ORJSON_RUNS) -> dict:
    """orjson bytes, the bridge frames streams.split would send it as, and the encode time."""
    if runs < 1:
        raise ValueError("runs must be positive")
    payload = orjson.dumps(item)
    timings = []
    for _ in range(runs):
        started = time.perf_counter()
        orjson.dumps(item)
        timings.append((time.perf_counter() - started) * 1000.0)
    pieces = split(item)
    return {"rows": len(item["time"]),
            "bytes": len(payload),
            "frames": len(pieces),
            "piecesBytes": sum(len(orjson.dumps(piece)) for piece in pieces),
            "fitsOneFrame": len(payload) <= FRAME_BUDGET,
            "orjsonMsMedian": round(statistics.median(timings), 3),
            "orjsonMsMin": round(min(timings), 3),
            "orjsonMsMax": round(max(timings), 3),
            "orjsonRuns": runs}


def memmove_cost(columns: dict, page_columns: dict, *, runs: int = MOVE_RUNS) -> dict:
    """Median milliseconds to prepend and to append one page to each of the 7 bar columns."""
    prepend, append = [], []
    for _ in range(runs):
        copies = {name: list(columns[name]) for name in COLUMN_NAMES}
        started = time.perf_counter()
        for name in COLUMN_NAMES:
            copies[name][:0] = page_columns[name]
        prepend.append((time.perf_counter() - started) * 1000.0)
        copies = {name: list(columns[name]) for name in COLUMN_NAMES}
        started = time.perf_counter()
        for name in COLUMN_NAMES:
            copies[name].extend(page_columns[name])
        append.append((time.perf_counter() - started) * 1000.0)
    return {"rows": len(page_columns["time"]),
            "columns": len(COLUMN_NAMES),
            "runs": runs,
            "prependMsMedian": round(statistics.median(prepend), 3),
            "prependMsMin": round(min(prepend), 3),
            "appendMsMedian": round(statistics.median(append), 3),
            "appendMsMin": round(min(append), 3),
            "method": MEMMOVE_METHOD}


def footprint(columns: dict, *, rows: int | None = None) -> dict:
    """Per-row and total Python-object footprint of one feed's columns (see FOOTPRINT_METHOD)."""
    list_bytes = {name: sys.getsizeof(values) for name, values in columns.items()}
    item_bytes = {name: sum(sys.getsizeof(value) for value in values) for name, values in columns.items()}
    ratio = rows if rows is not None else len(columns["time"])
    bar = sum(list_bytes[name] + item_bytes[name] for name in COLUMN_NAMES if name in columns)
    orderflow = sum(list_bytes[name] + item_bytes[name] for name in ORDERFLOW_COLUMNS if name in columns)
    total = bar + orderflow + sys.getsizeof(columns)
    return {"rows": ratio,
            "totalBytes": total,
            "bytesPerRow": round(total / ratio, 1) if ratio else 0.0,
            "barColumnsBytes": bar,
            "orderflowColumnsBytes": orderflow,
            "columnsDictBytes": sys.getsizeof(columns),
            "method": FOOTPRINT_METHOD}


def t2_rows(resident: int, visible_span: int) -> int:
    """T2: the most rows the main series may hold, min(resident, 5 * visible span)."""
    return min(resident, 5 * visible_span)


def phase2a_cost(window: Window, *, visible_bars: int = SLICE_VISIBLE_BARS,
                 indicators: int = PHASE2A_INDICATORS, runs: int = ORJSON_RUNS) -> dict:
    """The page phase 2A sends: one older page as a bars ``prepend`` plus each indicator's sliced
    replace, built with the real emitters, checked against T1 (<= 3 MiB total, one frame an item).

    The prepend is read off a feed that already holds the page in front of the window (as a live one
    does when its listener is told), so the item is exactly what ``bars_item(..., "prepend", ...)``
    produces; the indicator slice is ``flows.visible_slice``'s range of a full indicator output.
    """
    from modules.chart.backend.flows import (  # lazy: they pull the Pine stack
        bars_item,
        visible_slice,
    )

    columns = {name: window.page_columns[name] + window.columns[name] for name in window.columns}
    extended = build_feed(columns)
    prepend = encode_cost(bars_item(extended, "prepend", 0, window.page), runs=runs)
    prepend.update(op="prepend", pageRows=window.page, dropAfter=0)
    times = window.columns["time"]
    start, end = visible_slice(times, {"bars": visible_bars})
    full = indicator_item(window.columns)
    sliced = {"type": "indicator", "instanceId": full["instanceId"], "op": "replace", "replay": False,
              "time": times[start:end],
              "values": {name: column[start:end] for name, column in full["values"].items()},
              "colors": {name: column[start:end] for name, column in full["colors"].items()},
              "meta": full["meta"], "behindChart": full["behindChart"], "noScale": full["noScale"]}
    slice_cost = encode_cost(sliced, runs=runs)
    slice_cost.update(visibleBars=visible_bars, sliceStart=start, sliceRows=end - start)
    total_bytes = prepend["bytes"] + indicators * slice_cost["bytes"]
    total_frames = prepend["frames"] + indicators * slice_cost["frames"]
    # What the same page costs today: the whole window re-sent, bars and every indicator.
    today_bytes = len(orjson.dumps(replace_item(window.feed))) + indicators * len(orjson.dumps(full))
    return {"prepend": prepend,
            "indicatorSlice": slice_cost,
            "indicatorCount": indicators,
            "total": {"bytes": total_bytes, "frames": total_frames, "t1BudgetBytes": T1_BUDGET_BYTES,
                      "withinT1": total_bytes <= T1_BUDGET_BYTES,
                      "everyItemOneFrame": prepend["fitsOneFrame"] and slice_cost["fitsOneFrame"]},
            "comparison": {"todayBytes": today_bytes, "bytesSaved": today_bytes - total_bytes,
                           "ratio": round(today_bytes / total_bytes, 2) if total_bytes else 0.0}}


def window_checks(window: Window) -> dict:
    """What the synthetic window must satisfy for the measurements to mean anything."""
    times = window.columns["time"]
    ohlc_sane = all(high >= max(opening, close) and low <= min(opening, close)
                    for opening, high, low, close in zip(window.columns["open"], window.columns["high"],
                                                         window.columns["low"], window.columns["close"]))
    return {"residentRows": len(times),
            "columnCount": len(window.columns),
            "equalColumnLengths": {len(values) for values in window.columns.values()} == {window.resident},
            "timesStrictlyAscending": all(later > earlier for earlier, later in zip(times, times[1:])),
            "ohlcSane": ohlc_sane,
            "feedWhole": window.feed.raw.whole.is_set()}


def measure_window(window: Window, *, orjson_runs: int = ORJSON_RUNS, move_runs: int = MOVE_RUNS) -> dict:
    """Every number the baseline reports for this window."""
    resident_replace = replace_item(window.feed)
    indicator = indicator_item(window.columns)
    today_page = replace_item(window.feed)  # what one backfill step sends today: the whole window again
    today = encode_cost(today_page, runs=orjson_runs)
    today["op"] = "replace"
    forecast = {**encode_cost(prepend_page_item(window.feed, window.page_columns), runs=orjson_runs),
                "op": "prepend",
                "dropAfter": 0,
                "forecast": True,
                "spec": FORECAST_SPEC}
    return {"residentReplace": encode_cost(resident_replace, runs=orjson_runs),
            "indicatorReplace": encode_cost(indicator, runs=orjson_runs),
            "pageBackfill": {"pageRows": window.page,
                             "todayFullReplace": today,
                             "forecastPrependPage": forecast,
                             "comparison": {"bytesSaved": today["bytes"] - forecast["bytes"],
                                            "framesSaved": today["frames"] - forecast["frames"],
                                            "bytesRatio": round(today["bytes"] / forecast["bytes"], 2)}},
            "memmove": memmove_cost(window.columns, window.page_columns, runs=move_runs),
            "footprint": footprint(window.feed.columns, rows=window.resident),
            "t2": {"formula": "min(resident, 5 * visibleSpan)",
                   "residentRows": window.resident,
                   "rows": [{"visibleSpan": span, "rows": t2_rows(window.resident, span)}
                            for span in VISIBLE_SPANS]},
            "phase2a": phase2a_cost(window, runs=orjson_runs)}


# ------------------------------------------------------------------------------------------------- the report

def make_parameters(*, resident: int, page: int, bars_mode: str, quick: bool,
                    orjson_runs: int = ORJSON_RUNS, move_runs: int = MOVE_RUNS) -> dict:
    """The parameter set the measurements were taken with."""
    return {"residentBars": resident,
            "pageBars": page,
            "barsMode": bars_mode,
            "quick": quick,
            "timeframe": TIMEFRAME,
            "timeStepMs": TIME_STEP_MS,
            "firstTimeMs": TIME_START_MS,
            "firstPrice": START_PRICE,
            "columnNames": list(COLUMN_NAMES),
            "orderflowColumns": list(ORDERFLOW_COLUMNS),
            "generator": {"name": "lcg64", "seed": SEED, "note": "synthetic ascending bars, no random module"},
            "frameBudgetBytes": FRAME_BUDGET,
            "visibleSpans": list(VISIBLE_SPANS),
            "orjsonRuns": orjson_runs,
            "moveRuns": move_runs}


def _git(*args: str) -> str | None:
    try:
        done = subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True, check=False, timeout=15)
    except OSError:
        return None
    return done.stdout.strip() if done.returncode == 0 else None


def git_facts() -> dict:
    """The commit the baseline was measured on, and whether the tree was dirty."""
    commit = _git("rev-parse", "--short", "HEAD") or "unknown"
    return {"commit": commit, "dirty": bool(_git("status", "--porcelain", "--untracked-files=no"))}


def python_facts() -> dict:
    return {"version": platform.python_version(), "implementation": platform.python_implementation()}


def machine_facts() -> dict:
    return {"platform": platform.platform(), "machine": platform.machine(),
            "processor": platform.processor(), "cpuCount": os.cpu_count()}


def build_document(*, parameters: dict, checks: dict, measurements: dict, command_line: str,
                   measured_at: str | None = None, git: dict | None = None) -> dict:
    """The self-describing report: schema, environment, parameters, checks and measurements."""
    return {"schema": SCHEMA,
            "schemaVersion": SCHEMA_VERSION,
            "measuredAt": measured_at or datetime.now(UTC).isoformat(timespec="seconds"),
            "commandLine": command_line,
            "git": git if git is not None else git_facts(),
            "python": python_facts(),
            "machine": machine_facts(),
            "parameters": parameters,
            "checks": checks,
            "measurements": measurements}


def dump(document: dict, path: Path) -> Path:
    """Write the report as stable JSON (sorted keys, 2-space indent)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(document, indent=2, sort_keys=True) + chr(10), encoding="utf-8")
    return path


def _filename_part(text: str) -> str:
    return "".join(char if char.isalnum() or char in "._-" else "_" for char in text) or "unknown"


def default_report_path(commit: str) -> Path:
    return PERF_DIR / f"chart_window_{_filename_part(commit)}.json"


def output_path(path: Path) -> Path:
    """Resolve a result path and refuse anything outside output/perf/ (results live nowhere else)."""
    resolved = (path if path.is_absolute() else ROOT / path).resolve()
    perf = PERF_DIR.resolve()
    if perf not in resolved.parents:
        raise SystemExit(f"results go under {perf} only, not {resolved}")
    return resolved


def human_summary(document: dict) -> list[str]:
    """A short human summary of the report's headline numbers."""
    measurements = document["measurements"]
    parameters = document["parameters"]
    resident = measurements["residentReplace"]
    indicator = measurements["indicatorReplace"]
    page = measurements["pageBackfill"]
    today = page["todayFullReplace"]
    forecast = page["forecastPrependPage"]
    move = measurements["memmove"]
    foot = measurements["footprint"]
    t2 = measurements["t2"]
    mode = "quick" if parameters["quick"] else "full"
    return [
        f"chart window perf ({mode}): {parameters['residentBars']:,} resident bars, "
        f"{parameters['pageBars']:,}-bar page, commit {document['git']['commit']}, "
        f"python {document['python']['version']}",
        f"  resident bars replace : {resident['bytes']:,} B, {resident['frames']} frames "
        f"({resident['piecesBytes']:,} B in pieces), orjson median {resident['orjsonMsMedian']} ms",
        f"  indicator replace     : {indicator['bytes']:,} B, {indicator['frames']} frames, "
        f"orjson median {indicator['orjsonMsMedian']} ms",
        f"  backfill page today   : {today['bytes']:,} B, {today['frames']} frames, "
        f"{today['orjsonMsMedian']} ms vs forecast prepend {forecast['bytes']:,} B, "
        f"{forecast['frames']} frame, {forecast['orjsonMsMedian']} ms",
        f"  memmove {move['rows']:,} rows x {move['columns']} columns: prepend median "
        f"{move['prependMsMedian']} ms, append median {move['appendMsMedian']} ms",
        f"  feed footprint        : {foot['totalBytes']:,} B total, {foot['bytesPerRow']} B/row "
        f"({foot['barColumnsBytes']:,} B bars + {foot['orderflowColumnsBytes']:,} B orderflow None columns)",
        "  T2 rows               : " + "; ".join(
            f"{item['visibleSpan']:,} visible -> {item['rows']:,} rows" for item in t2["rows"]),
        f"  2A page               : prepend {measurements['phase2a']['prepend']['bytes']:,} B / "
        f"{measurements['phase2a']['prepend']['frames']} frame + {measurements['phase2a']['indicatorCount']} slices x "
        f"{measurements['phase2a']['indicatorSlice']['bytes']:,} B = "
        f"{measurements['phase2a']['total']['bytes']:,} B / {measurements['phase2a']['total']['frames']} frames "
        f"(T1 {'pass' if measurements['phase2a']['total']['withinT1'] else 'FAIL'}; "
        f"today {measurements['phase2a']['comparison']['todayBytes']:,} B)",
    ]


# ------------------------------------------------------------------------------------------------- command line

def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="perf_chart_window",
        description="Phase 0 baseline for the chart data window: offline synthetic bars, no Market, no network.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="Writes the report to output/perf/ only (the requested file and chart_window_latest.json).",
    )
    parser.add_argument("--resident", type=int, default=None,
                        help=f"resident bars (default {DEFAULT_RESIDENT:,}; {QUICK_RESIDENT:,} with --quick)")
    parser.add_argument("--page", type=int, default=None,
                        help=f"one backfill page, older bars (default {DEFAULT_PAGE:,}; {QUICK_PAGE:,} with --quick)")
    parser.add_argument("--bars-mode", choices=("offline",), default="offline",
                        help="where the bars come from: offline synthetic only (no Market, no network)")
    parser.add_argument("--quick", action="store_true",
                        help=f"smoke run on a small window ({QUICK_RESIDENT:,} resident, {QUICK_PAGE:,}-bar page)")
    parser.add_argument("--out", type=Path, default=None,
                        help="the report to write (under output/perf/; default output/perf/chart_window_<rev>.json)")
    args = parser.parse_args(argv)

    resident = args.resident if args.resident is not None else (QUICK_RESIDENT if args.quick else DEFAULT_RESIDENT)
    page = args.page if args.page is not None else (QUICK_PAGE if args.quick else DEFAULT_PAGE)
    if resident < 1 or page < 1:
        parser.error("--resident and --page must be positive")

    started = time.perf_counter()
    window = build_window(resident, page)
    document = build_document(
        parameters=make_parameters(resident=resident, page=page, bars_mode=args.bars_mode, quick=args.quick),
        checks=window_checks(window),
        measurements=measure_window(window),
        command_line=shlex.join(sys.argv),
    )
    git = document["git"]
    out = output_path(args.out) if args.out is not None else output_path(default_report_path(git["commit"]))
    latest = output_path(PERF_DIR / LATEST_NAME)
    dump(document, out)
    if latest != out:
        dump(document, latest)

    print(chr(10).join(human_summary(document)))
    written = out.relative_to(ROOT).as_posix() if out.is_relative_to(ROOT) else str(out)
    if latest == out:
        print(f"  wrote {written} ({time.perf_counter() - started:.1f} s)")
    else:
        latest_shown = latest.relative_to(ROOT).as_posix() if latest.is_relative_to(ROOT) else str(latest)
        print(f"  wrote {written} and {latest_shown} ({time.perf_counter() - started:.1f} s)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
