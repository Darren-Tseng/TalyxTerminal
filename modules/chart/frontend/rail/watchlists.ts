/* Watchlists: the workspace's lists (Market keeps them; market.watchlists stream brings every change) and Market's
   quotes for the rows shown. The section operations are pure so the panel's menus stay thin and their behaviour is
   testable without a backend. */
import { useEffect, useState } from "react";
import type { Json, ModuleContext } from "@talyx/sdk";
import type { Instrument } from "@talyx/vocab";
import { createClient, type ContractTypes } from "../../../market/public/ts/types";
import { t } from "../i18n";
import { message, store } from "../store";
import type { Section, Watchlist } from "../wire";

type QuotesItem = ContractTypes["stream:quotes"]["item"]["items"][number];
export type QuoteRow = Pick<QuotesItem, "quote" | "problem">;

/** Watchlists larger than this stay in Market; Chart's rail and alert picker only show lists up to 200 symbols. */
export const MAX_CHART_WATCHLIST_MEMBERS = 200;

export function watchlistMemberCount(list: Watchlist): number {
  let total = 0;
  for (const section of list.sections ?? []) total += section.members?.length ?? 0;
  return total;
}

export function isChartWatchlistEligible(list: Watchlist): boolean {
  return watchlistMemberCount(list) <= MAX_CHART_WATCHLIST_MEMBERS;
}

/** Localize Market's seeded default watchlist name so Chinese UI never displays mixed "Watchlist". */
export function watchlistDisplayName(name: string): string {
  return name.trim() === "Watchlist" ? t("Watchlist") : name;
}

/** Format a watchlist picker label for alerts without producing mixed "自选：Watchlist" on the default list. */
export function watchlistAlertLabel(name: string): string {
  if (name.trim() === "Watchlist") return t("Default watchlist");
  return t("Watchlist: {name}", { name });
}

export async function createWatchlist(ctx: ModuleContext, name: string): Promise<string | null> {
  const client = createClient(ctx);
  const res = await client.write_watchlist({ operation: { op: "create", name, sections: [{ name: "" }] } });
  return res.watchlist?.id ?? null;
}

export async function deleteWatchlist(ctx: ModuleContext, watchlistId: string): Promise<void> {
  const client = createClient(ctx);
  await client.write_watchlist({ operation: { op: "delete", watchlistId } });
}

/** One change to a list at its current revision (a list changed elsewhere first is refused and the refusal shown). */
export async function editWatchlist(ctx: ModuleContext, watchlistId: string, change: (list: Watchlist) => { name?: string; sections?: Section[] } | null): Promise<void> {
  const list = store.getState().watchlists[watchlistId], patch = change(list);
  if (!patch) return;
  const client = createClient(ctx);
  await client.write_watchlist({
    operation: {
      op: "update",
      watchlistId,
      revision: list.revision,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.sections !== undefined ? {
        sections: patch.sections.map(sec => ({
          id: sec.id,
          name: sec.name,
          members: sec.members.map(m => ({ instrument: m.instrument as unknown as NonNullable<NonNullable<ContractTypes["instruments.get"]["input"]["records"]>[number]> })),
        })),
      } : {}),
    },
  });
}

/** A section id nothing uses: "s<n>" after the sections there are (a renamed or deleted section's id stays free). */
export function nextSectionId(sections: Section[]): string {
  const used = new Set(sections.map(section => section.id));
  let index = sections.length + 1;
  while (used.has(`s${index}`)) index += 1;
  return `s${index}`;
}

/** The list's sections with one empty section appended: a new category starts empty, its name from the user. */
export function addSection(sections: Section[], name: string): Section[] {
  return [...sections, { id: nextSectionId(sections), name, members: [] }];
}

/** The list's sections with one renamed; the others (and their members) stay as they were. */
export function renameSection(sections: Section[], sectionId: string, name: string): Section[] {
  return sections.map(section => section.id === sectionId ? { ...section, name } : section);
}

/** The list's sections without one; its members move to the end of the first section left, in their order. Deleting the
    only section is refused (a list always has at least one), which the panel shows as an error. */
export function deleteSection(sections: Section[], sectionId: string): { ok: true; sections: Section[] } | { ok: false } {
  const removed = sections.find(section => section.id === sectionId);
  if (!removed) return { ok: true, sections };
  if (sections.length <= 1) return { ok: false };
  const kept = sections.filter(section => section.id !== sectionId);
  return { ok: true, sections: kept.map((section, index) => index === 0 ? { ...section, members: [...section.members, ...removed.members] } : section) };
}

/** The inline naming bar: a new list, a renamed list, or a section of the chosen list. */
export type WatchlistNaming = { mode: "create" | "rename" | "addSection" | "renameSection"; name: string; sectionId?: string };

/** What a typed name does, as a request the panel sends. Creating a list needs no existing list to edit; the other
    modes do, and a blank name or a section edit without a section sends nothing. */
export type NamingRequest =
  | { kind: "create"; name: string }
  | { kind: "rename"; listId: string; name: string }
  | { kind: "addSection"; listId: string; name: string }
  | { kind: "renameSection"; listId: string; sectionId: string; name: string };

export function namingRequest(naming: WatchlistNaming | null, list: Watchlist | undefined): NamingRequest | null {
  if (!naming) return null;
  const name = naming.name.trim();
  if (!name) return null;
  if (naming.mode === "create") return { kind: "create", name };
  if (!list) return null;
  if (naming.mode === "rename") return { kind: "rename", listId: list.id, name };
  if (naming.mode === "addSection") return { kind: "addSection", listId: list.id, name };
  return naming.sectionId ? { kind: "renameSection", listId: list.id, sectionId: naming.sectionId, name } : null;
}

/** The sections with the instrument appended to the chosen section (the first when none is chosen; a list without
    sections gets one). Null when the list already holds the instrument: a symbol lives in one section of the list. */
export function addMember(sections: Section[], instrument: Instrument, sectionId?: string): Section[] | null {
  if (sections.some(section => section.members.some(member => member.instrument.instrumentId === instrument.instrumentId))) return null;
  if (!sections.length) return [{ id: "main", name: "", members: [{ instrument }] }];
  const target = Math.max(0, sections.findIndex(section => section.id === sectionId));
  return sections.map((section, index) => index === target ? { ...section, members: [...section.members, { instrument }] } : section);
}

/** A new symbol goes at the end of the section the user chose (the '+' menu), else the list's first section. */
export function addToWatchlist(ctx: ModuleContext, watchlistId: string, instrument: Instrument, sectionId?: string): Promise<void> {
  return editWatchlist(ctx, watchlistId, list => {
    const sections = addMember(list.sections, instrument, sectionId);
    return sections ? { sections } : null;
  });
}

export function removeFromWatchlist(ctx: ModuleContext, watchlistId: string, instrumentId: string): Promise<void> {
  return editWatchlist(ctx, watchlistId, list => ({
    sections: list.sections.map(section => ({ ...section, members: section.members.filter(member => member.instrument.instrumentId !== instrumentId) })),
  }));
}

/** Market's quotes for these instruments; the set is subscribed again when it changes (Market keeps the upstreams). */
export function useQuotes(ctx: ModuleContext, instruments: Instrument[]): { quotes: Record<string, QuoteRow>; error: string | null } {
  const [quotes, setQuotes] = useState<Record<string, QuoteRow>>({});
  const [error, setError] = useState<string | null>(null);
  const key = instruments.map(item => item.instrumentId).join(",");
  useEffect(() => {
    if (!instruments.length) return;
    setError(null);
    const params = { instruments } as ContractTypes["stream:quotes"]["params"];
    const subscription = ctx.streams.subscribe("market.quotes", params as unknown as Json, value => {
      const item = value as unknown as ContractTypes["stream:quotes"]["item"];
      setQuotes(current => ({ ...current, ...Object.fromEntries(item.items.map(row => [row.instrumentId, { quote: row.quote, problem: row.problem }])) }));
    }, { onEnd: failed => { if (failed) setError(failed.message); } });
    const opened = subscription.then(value => value, failed => { setError(message(failed)); return null; });
    return () => { void opened.then(value => value?.close()); };
  // The instruments are keyed by id: the same set is the same subscription.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx, key]);
  return { quotes, error };
}
