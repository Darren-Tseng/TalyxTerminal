/* Unit tests for the macro release card's Actual-vs-Previous direction arrow: numeric parsing,
   direction truth table, and card rendering (only mark M gets an arrow, grid children stay flat). */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ModuleContext } from "@talyx/sdk";
import type { ChartEventItem, EventBadgeHit } from "../engine/eventMarksPrimitive";
import { chartStyles } from "../styles";
import { EventMarkCard, macroDirection, parseMacroNumber } from "./EventMarks";

const ARROW_UP_PATH = 'd="m5 12 7-7 7 7M12 19V5"';
const ARROW_DOWN_PATH = 'd="M12 5v14M19 12l-7 7-7-7"';

function eventItem(mark: ChartEventItem["mark"], details: Record<string, unknown>, overrides: Partial<ChartEventItem> = {}): ChartEventItem {
  return {
    id: "ev-1",
    kind: mark === "E" ? "earnings" : mark === "D" ? "action" : "macro",
    mark,
    provider: "wscn_calendar",
    title: mark === "E" ? "AAPL Q3 Earnings" : "US CPI YoY",
    summary: "",
    time: "2026-12-19T13:30:00Z",
    importance: 3,
    details,
    ...overrides,
  };
}

function renderCard(event: ChartEventItem): string {
  const hit: EventBadgeHit = {
    kind: "standing",
    key: "standing-1",
    barTime: 0,
    mark: event.mark as EventBadgeHit["mark"],
    events: [event],
    x: 120,
    y: 80,
  };
  return renderToStaticMarkup(createElement(EventMarkCard, {
    ctx: {} as unknown as ModuleContext,
    hit,
    pinned: false,
    paneWidth: 640,
    paneTop: 100,
    timeZone: "UTC",
    onClose: () => undefined,
  }));
}

/** Opening tags of the grid's direct span children so nested spans cannot hide a broken odd/even alternation. */
function directSpanTags(gridHtml: string): string[] {
  const tags: string[] = [];
  const tagRe = /<(\/?)([a-zA-Z][\w:-]*)([^>]*)>/g;
  let depth = 0;
  for (let match = tagRe.exec(gridHtml); match; match = tagRe.exec(gridHtml)) {
    const closing = match[1] === "/";
    const selfClosing = /\/\s*$/.test(match[3]);
    if (closing) {
      depth -= 1;
      continue;
    }
    if (depth === 0 && match[2] === "span") tags.push(match[0]);
    if (!selfClosing) depth += 1;
  }
  return tags;
}

function gridHtml(html: string): string {
  const match = /<div class="chart-event-grid">([\s\S]*?)<\/div>/.exec(html);
  expect(match).not.toBeNull();
  return match![1];
}

describe("parseMacroNumber", () => {
  it("parses percentages, plain numbers, currency, thousands commas, negatives and unicode minus", () => {
    expect(parseMacroNumber("2.7%")).toBe(2.7);
    expect(parseMacroNumber("4.25%")).toBe(4.25);
    expect(parseMacroNumber("54.6")).toBe(54.6);
    expect(parseMacroNumber("$2.35")).toBe(2.35);
    expect(parseMacroNumber("1,234.5")).toBe(1234.5);
    expect(parseMacroNumber("1,234,567.89")).toBe(1234567.89);
    expect(parseMacroNumber("-0.3%")).toBe(-0.3);
    expect(parseMacroNumber("\u22121.25")).toBe(-1.25);
    expect(parseMacroNumber("\u2212240B")).toBe(-240_000_000_000);
    expect(parseMacroNumber("(0.3%)")).toBe(-0.3);
    expect(parseMacroNumber("($2.35)")).toBe(-2.35);
    expect(parseMacroNumber("-$" + "2.35")).toBe(-2.35);
    expect(parseMacroNumber("$" + "-2.35")).toBe(-2.35);
    expect(parseMacroNumber("+2.7%")).toBe(2.7);
    expect(parseMacroNumber(" 2.7% ")).toBe(2.7);
    expect(parseMacroNumber("2.7 %")).toBe(2.7);
    expect(parseMacroNumber(".5")).toBe(0.5);
    expect(parseMacroNumber("-0.0%")).toBe(0);
    expect(parseMacroNumber(0)).toBe(0);
  });

  it("scales K/M/B/T magnitudes and Chinese 万/亿/万亿 magnitudes with trailing unit words", () => {
    expect(parseMacroNumber("193K")).toBe(193_000);
    expect(parseMacroNumber("193k")).toBe(193_000);
    expect(parseMacroNumber("1.5M")).toBe(1_500_000);
    expect(parseMacroNumber("-240B")).toBe(-240_000_000_000);
    expect(parseMacroNumber("2T")).toBe(2_000_000_000_000);
    expect(parseMacroNumber("328.8万桶")).toBe(3_288_000);
    expect(parseMacroNumber("328.8万")).toBe(3_288_000);
    expect(parseMacroNumber("1.2亿")).toBe(120_000_000);
    expect(parseMacroNumber("1.2万亿")).toBe(1_200_000_000_000);
    expect(parseMacroNumber("1.2万亿元")).toBe(1_200_000_000_000);
    expect(parseMacroNumber("-3.5万人")).toBe(-35_000);
    expect(parseMacroNumber("1.2万桶/日")).toBe(12_000);
    expect(parseMacroNumber(4.25)).toBe(4.25);
    expect(parseMacroNumber(-240)).toBe(-240);
  });

  it("rejects missing, placeholder, range, multi-number and malformed values", () => {
    const invalid: unknown[] = [
      null, undefined, "", "   ", "N/A", "n/a", "--", "—", "-", "+", "null", "NaN", "Infinity",
      "2.5%-3.0%", "2.5% - 3.0%", "2.5–3.0", "2.5~3.0", "2.5% / 3.0%",
      "1.2 3.4", "1 234", "1,23", "12,34", "1,234,", "1.2.3", "12.3.4", "1.", ".", "e5",
      "(0.3%", "0.3%)", "((0.3%))", "(-0.3%)", "-(0.3%)",
      "1.2万3", "1.2万-3", "1.2$", "1.2%x", "1.2Kx", "1.2Mbits", "54.6abc", "abc", "$", "2.7%%",
      Infinity, -Infinity, NaN,
    ];
    for (const value of invalid) expect(parseMacroNumber(value), String(value)).toBeNull();
  });
});

describe("macroDirection", () => {
  it("compares Actual against Previous across units and signs", () => {
    expect(macroDirection("2.7%", "2.5%")).toBe("up");
    expect(macroDirection("2.5%", "2.7%")).toBe("down");
    expect(macroDirection("4.25%", "4.50%")).toBe("down");
    expect(macroDirection("54.6", "54.5")).toBe("up");
    expect(macroDirection("54.6", "54.6")).toBeNull();
    expect(macroDirection("2.70%", "2.7%")).toBeNull();
    expect(macroDirection("193K", "190K")).toBe("up");
    expect(macroDirection("193K", "19.3万")).toBeNull();
    expect(macroDirection("1.2M", "120万")).toBeNull();
    expect(macroDirection("-240B", "-245B")).toBe("up");
    expect(macroDirection("-240B", "-230B")).toBe("down");
    expect(macroDirection("-240B", "-240000M")).toBeNull();
    expect(macroDirection("$2.35", "$2.30")).toBe("up");
    expect(macroDirection("1,234.5", "1,234.4")).toBe("up");
    expect(macroDirection("328.8万桶", "300万桶")).toBe("up");
    expect(macroDirection("328.8万桶", "300万桶")).not.toBe("down");
    expect(macroDirection("1.2万", "12,000")).toBeNull();
    expect(macroDirection("1.2万", "11,999")).toBe("up");
    expect(macroDirection("1.5万", "14K")).toBe("up");
    expect(macroDirection("1.2万亿", "1.1万亿")).toBe("up");
    expect(macroDirection("\u22120.3%", "-0.3%")).toBeNull();
    expect(macroDirection("(0.3%)", "0.3%")).toBe("down");
    expect(macroDirection("-0.3%", "(0.5%)")).toBe("up");
    expect(macroDirection("0%", "0.0%")).toBeNull();
    expect(macroDirection("0.0%", "-0.1%")).toBe("up");
    expect(macroDirection(2.7, 2.5)).toBe("up");
    expect(macroDirection(2, 2)).toBeNull();
  });

  it("returns null when either side is missing or unparseable", () => {
    const cases: [unknown, unknown][] = [
      ["2.7%", null],
      [null, "2.7%"],
      ["2.7%", undefined],
      ["2.7%", ""],
      ["2.7%", "N/A"],
      ["N/A", "2.7%"],
      ["--", "2.7%"],
      ["2.5%-3.0%", "2.5%"],
      ["2.7%", "2.6%-2.7%"],
      ["1.2 3.4", "1.2"],
      [Infinity, 1],
      [2.7, NaN],
    ];
    for (const [actual, previous] of cases) expect(macroDirection(actual, previous)).toBeNull();
  });
});

describe("EventMarkCard macro direction arrow", () => {
  it("shows an upward arrow with localized accessible label and up-color token when Actual is higher", () => {
    const html = renderCard(eventItem("M", { actual: "2.7%", forecast: "2.6%", previous: "2.5%" }));
    expect(html).toContain('data-direction="up"');
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="Higher than previous"');
    expect(html).toContain('title="Higher than previous"');
    expect(html).toContain(ARROW_UP_PATH);
    expect(html).not.toContain(ARROW_DOWN_PATH);
    expect(html).not.toContain('data-direction="down"');
    expect(html).toContain('<span>Actual</span><span class="chart-event-value"><span class="chart-event-value-text">2.7%</span>');
  });

  it("shows a downward arrow with lower-color token when Actual is lower", () => {
    const html = renderCard(eventItem("M", { actual: "2.5%", previous: "2.7%" }));
    expect(html).toContain('data-direction="down"');
    expect(html).toContain('aria-label="Lower than previous"');
    expect(html).toContain('title="Lower than previous"');
    expect(html).toContain(ARROW_DOWN_PATH);
    expect(html).not.toContain(ARROW_UP_PATH);
    expect(html).not.toContain('data-direction="up"');
  });

  it("omits the arrow for equal, missing or unparseable values while keeping the value cell", () => {
    const equal = renderCard(eventItem("M", { actual: "2.7%", previous: "2.70%" }));
    const missingPrevious = renderCard(eventItem("M", { actual: "2.7%", forecast: "2.6%" }));
    const placeholderPrevious = renderCard(eventItem("M", { actual: "2.7%", previous: "N/A" }));
    const rangeActual = renderCard(eventItem("M", { actual: "2.5%-3.0%", previous: "2.0%" }));
    const mixedEqual = renderCard(eventItem("M", { actual: "1.2万", previous: "12,000" }));
    for (const html of [equal, missingPrevious, placeholderPrevious, rangeActual, mixedEqual]) {
      expect(html).not.toContain("chart-event-trend");
      expect(html).not.toContain(ARROW_UP_PATH);
      expect(html).not.toContain(ARROW_DOWN_PATH);
      expect(html).toContain('class="chart-event-value"');
      expect(html).toContain('class="chart-event-value-text"');
    }
    expect(equal).toContain(">2.7%</span>");
  });

  it("keeps the value wrapper as one direct grid span so odd/even cell selectors still alternate", () => {
    const html = renderCard(eventItem("M", { actual: "328.8万桶", forecast: "300万桶", previous: "310万桶" }));
    const tags = directSpanTags(gridHtml(html));
    expect(tags).toHaveLength(6);
    expect(tags[0]).toBe("<span>");
    expect(tags[1]).toBe('<span class="chart-event-value">');
    expect(tags.some(tag => tag.includes("chart-event-trend"))).toBe(false);
    expect(html).toContain('data-direction="up"');
  });

  it("does not add arrows to earnings, dividend or split cards", () => {
    const earnings = renderCard(eventItem("E", { epsActual: 1.2, epsEstimate: 1.1, actual: "5%", previous: "1%" }));
    const dividend = renderCard(eventItem("D", { amount: 0.25, actual: "5%", previous: "1%" }));
    const split = renderCard(eventItem("S", { ratio: "2:1", actual: "5%", previous: "1%" }));
    for (const html of [earnings, dividend, split]) {
      expect(html).not.toContain("chart-event-trend");
      expect(html).not.toContain("Higher than previous");
      expect(html).not.toContain("Lower than previous");
      expect(html).not.toContain(ARROW_UP_PATH);
    }
    expect(earnings).toContain("EPS actual");
  });

  it("styles arrows with the global up/down tokens and keeps the event grid direct-child selectors", () => {
    expect(chartStyles).toContain(".chart-event-grid > span:nth-child(odd) { color: var(--tx-text-3); }");
    expect(chartStyles).toContain(".chart-event-grid > span:nth-child(even) { text-align: right; color: var(--tx-text); }");
    expect(chartStyles).toContain(".chart-event-value { display: flex; align-items: center; justify-content: flex-end; gap: 3px; min-width: 0; }");
    expect(chartStyles).toContain(".chart-event-value-text { min-width: 0; overflow-wrap: anywhere; }");
    expect(chartStyles).toContain(".chart-event-trend .tx-icon { width: 12px; height: 12px;");
    expect(chartStyles).toContain('.chart-event-trend[data-direction="up"] { color: var(--tx-up); }');
    expect(chartStyles).toContain('.chart-event-trend[data-direction="down"] { color: var(--tx-down); }');
  });
});
