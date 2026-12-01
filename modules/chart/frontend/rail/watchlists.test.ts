import { describe, expect, it } from "vitest";
import type { Instrument } from "@talyx/vocab";
import type { Section } from "../wire";
import { addMember, addSection, deleteSection, nextSectionId, renameSection } from "./watchlists";

/** A list section as the backend stores it: an id, a name and its instruments. */
const section = (id: string, name: string, instruments: string[] = []): Section => ({
  id, name, members: instruments.map(instrumentId => ({ instrument: { instrumentId, displaySymbol: instrumentId } as Instrument })),
});
const describeSections = (sections: Section[]): string[] =>
  sections.map(item => `${item.id}:${item.name}[${item.members.map(member => member.instrument.instrumentId).join(",")}]`);

describe("watchlist sections", () => {
  it("names a new section after the sections there are, skipping an id that is already used", () => {
    expect(nextSectionId([])).toBe("s1");
    expect(nextSectionId([section("s1", "Crypto"), section("s2", "Stocks")])).toBe("s3");
    expect(nextSectionId([section("s1", "Crypto"), section("s3", "Stocks")])).toBe("s4");
  });

  it("adds an empty section at the end and leaves the existing ones as they were", () => {
    const before = [section("s1", "Crypto", ["BTC"]), section("s2", "Stocks", ["AAPL"])];
    const after = addSection(before, "Funds");
    expect(describeSections(after)).toEqual(["s1:Crypto[BTC]", "s2:Stocks[AAPL]", "s3:Funds[]"]);
    expect(before).toHaveLength(2);
  });

  it("renames one section and keeps its members and every other section", () => {
    const before = [section("s1", "Crypto", ["BTC"]), section("s2", "Stocks", ["AAPL"])];
    expect(describeSections(renameSection(before, "s2", "Equities"))).toEqual(["s1:Crypto[BTC]", "s2:Equities[AAPL]"]);
    expect(describeSections(renameSection(before, "missing", "Mine"))).toEqual(["s1:Crypto[BTC]", "s2:Stocks[AAPL]"]);
  });

  it("deletes a section, moving its members in order to the end of the first section left", () => {
    const before = [section("s1", "Crypto", ["BTC"]), section("s2", "Stocks", ["AAPL", "MSFT"]), section("s3", "Funds", ["SPY"])];
    const result = deleteSection(before, "s2");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(describeSections(result.sections)).toEqual(["s1:Crypto[BTC,AAPL,MSFT]", "s3:Funds[SPY]"]);
  });

  it("refuses to delete the only section, and ignores an id it does not have", () => {
    expect(deleteSection([section("s1", "Crypto", ["BTC"])], "s1").ok).toBe(false);
    const before = [section("s1", "Crypto", ["BTC"]), section("s2", "Stocks", ["AAPL"])];
    const result = deleteSection(before, "missing");
    expect(result.ok).toBe(true);
    if (result.ok) expect(describeSections(result.sections)).toEqual(["s1:Crypto[BTC]", "s2:Stocks[AAPL]"]);
  });

  it("appends an instrument to the chosen section", () => {
    const before = [section("s1", "Crypto", ["BTC"]), section("s2", "Stocks", ["AAPL"])];
    expect(describeSections(addMember(before, { instrumentId: "NVDA", displaySymbol: "NVDA" } as Instrument, "s2")!))
      .toEqual(["s1:Crypto[BTC]", "s2:Stocks[AAPL,NVDA]"]);
  });

  it("falls back to the first section when none is chosen (or the chosen one is gone) and to a new one for a list without sections", () => {
    const before = [section("s1", "Crypto", ["BTC"]), section("s2", "Stocks", ["AAPL"])];
    expect(describeSections(addMember(before, { instrumentId: "ETH", displaySymbol: "ETH" } as Instrument)!))
      .toEqual(["s1:Crypto[BTC,ETH]", "s2:Stocks[AAPL]"]);
    expect(describeSections(addMember(before, { instrumentId: "SOL", displaySymbol: "SOL" } as Instrument, "gone")!))
      .toEqual(["s1:Crypto[BTC,SOL]", "s2:Stocks[AAPL]"]);
    expect(describeSections(addMember([], { instrumentId: "BTC", displaySymbol: "BTC" } as Instrument)!)).toEqual(["main:[BTC]"]);
  });

  it("keeps one copy of a symbol in the whole list, whichever section is chosen", () => {
    const before = [section("s1", "Crypto", ["BTC"]), section("s2", "Stocks", ["AAPL"])];
    expect(addMember(before, { instrumentId: "AAPL", displaySymbol: "AAPL" } as Instrument, "s1")).toBeNull();
    expect(addMember(before, { instrumentId: "BTC", displaySymbol: "BTC" } as Instrument, "s2")).toBeNull();
  });
});
