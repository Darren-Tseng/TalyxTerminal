import { t } from "./i18n";
import { useEffect, useId, useRef, useState } from "react";
import { TxButton, TxEmpty, TxIconButton, TxSearch, TxSelect, TxSkeleton, TxTabs, TxTag, type ModuleContext } from "@talyx/sdk";
import type { Instrument, SeriesId } from "@talyx/vocab";
import { createClient, type ContractTypes } from "../public/ts/types";

export type SearchViewProps = ContractTypes["view:search_box"];
type SearchOutput = ContractTypes["instruments.search"]["output"];
type Result = SearchOutput["results"][number];
type CatalogState = SearchOutput["venues"][number];
type BrowseOutput = ContractTypes["instruments.browse"]["output"];
type BrowseVenue = BrowseOutput["venues"][number];
type CallerAction = NonNullable<SearchViewProps["callerActions"]>[number];

const assets = [
  { value: "", label: t("All") }, { value: "crypto", label: t("Crypto") }, { value: "equity", label: t("Stocks") },
  { value: "fund", label: t("Funds") }, { value: "index", label: t("Indices") }, { value: "fx", label: t("Forex") },
];
const products: Record<string, string> = { spot: t("Spot"), swap: t("Perpetual"), future: t("Futures"), option: t("Options") };
const kinds: Record<string, string> = { equity: t("Stock"), fund: t("Fund"), index: t("Index"), fx: t("Forex"), commodity: t("Commodity") };
const families: Record<string, string> = { listings: t("listings"), ...Object.fromEntries(Object.entries(products).map(([key, label]) => [key, label.toLowerCase()])) };

/** A 24-hour quote volume as people read it: 1.2B, 340M. */
const compactVolume = (value: string) => {
  const number = Number(value);
  return Number.isFinite(number) ? new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(number) : value;
};

const dateOf = (ns: string | null) => ns === null ? "" : new Date(Number(BigInt(ns) / 1_000_000n)).toISOString().slice(0, 10);

/** The code with the typed part marked, as TradingView's search does. */
function Matched({ text, query }: { text: string; query: string }) {
  const typed = query.trim().toUpperCase().replace(/[\s/:-]/g, "");
  const at = typed ? text.toUpperCase().indexOf(typed) : -1;
  if (at < 0) return <>{text}</>;
  return <>{text.slice(0, at)}<mark className="market-search-match">{text.slice(at, at + typed.length)}</mark>{text.slice(at + typed.length)}</>;
}
const kindLabel = (instrument: Instrument) => instrument.identityVersion === 2 ? kinds[instrument.assetClass] ?? instrument.assetClass : products[instrument.marketType] ?? instrument.marketType;

/** The groups as the product-type filter leaves them: only that product's instruments, and a group left with none is
    dropped rather than shown as an empty exchange section. A group that failed keeps its problem. */
export function productGroups(groups: BrowseVenue[], product: string): BrowseVenue[] {
  if (!product) return groups;
  return groups.flatMap(venue => {
    const instruments = venue.instruments.filter(instrument => instrument.marketType === product);
    return instruments.length || venue.problem ? [{ ...venue, instruments }] : [];
  });
}

/** Catalog loading or failing, in the user's words; nothing when every catalog answered. */
function CatalogFeedback({ states, onRetry }: { states: CatalogState[]; onRetry: () => void }) {
  const failed = states.filter(item => item.state === "failed"), loading = states.filter(item => item.state === "loading");
  const name = (item: CatalogState) => `${item.venueName} ${families[item.family] ?? item.family}`;
  const failures = [...new Set(failed.map(item => [403, 451].includes(item.problem?.status ?? 0)
    ? t("{Source} isn't available in your region. Change your proxy, then retry.", {Source: item.venueName})
    : item.problem?.message || t("Couldn't load")))];
  return <>
    {!!loading.length && <p role="status" className="tx-hint">{t("Still loading: {loading}", { loading: loading.map(name).join(", ") })}</p>}
    {!!failed.length && <div role="alert" className="market-search-source-error tx-hint">
      <span>{failures[0]} {failures.length > 1 && <span tabIndex={0} title={failures.join("\n")}>+{failures.length - 1}</span>}</span>
      <TxButton size="sm" variant="quiet" onClick={onRetry}>{t("Retry")}</TxButton>
    </div>}
  </>;
}

/** One row of the list: an exchange group before anything is typed, a search result otherwise. */
type Row = { instrument: Instrument; result?: Result };

export function SearchBox({ ctx, props, onSelected, onCallerAction, onClosed, autoFocus = true }: {
  ctx: ModuleContext; props: SearchViewProps; autoFocus?: boolean;
  onSelected: (instrument: Instrument, series: SeriesId | null) => void;
  onCallerAction?: (action: CallerAction, instrument: Instrument) => void;
  onClosed?: () => void;
}) {
  const [query, setQuery] = useState(props.query ?? "");
  const [asset, setAsset] = useState(""), [product, setProduct] = useState("");
  const [exchange, setExchange] = useState("");
  const [results, setResults] = useState<Result[]>([]), [states, setStates] = useState<CatalogState[]>([]);
  const [cursor, setCursor] = useState<string | null>(null), [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null), [retry, setRetry] = useState(0);
  const [browse, setBrowse] = useState<BrowseVenue[] | null>(null), [browsing, setBrowsing] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [active, setActive] = useState<string | null>(null);
  // Bumped when the platform's data channel changes: both requests were built for the old endpoints and run again.
  const [channelVersion, setChannelVersion] = useState(0);
  const latest = useRef(0), listId = useId(), list = useRef<HTMLDivElement>(null);
  const search = useRef(createClient(ctx)["instruments.search"]);
  const browseCall = useRef(createClient(ctx)["instruments.browse"]);
  useEffect(() => setQuery(props.query ?? ""), [props.query]);
  // The channel is a platform setting the backend reads on every request: a change makes the groups and results
  // stale, so they are dropped and the requests below run again against the new endpoints.
  useEffect(() => {
    let closed = false;
    let close: (() => Promise<void>) | null = null;
    void ctx.streams.subscribe("platform.settings.changes", {}, item => {
      const change = item as { module?: string; keys?: string[] };
      if (change.module !== "market" || !(change.keys ?? []).includes("dataChannel")) return;
      setBrowse(null); setBrowseError(null); setResults([]); setStates([]);
      setCursor(null); setError(null); setActive(null);
      setChannelVersion(value => value + 1);
    }).then(subscription => { if (closed) void subscription.close(); else close = subscription.close; }, () => undefined);
    return () => { closed = true; void close?.(); };
  }, [ctx]);
  // The exchange groups belong to the crypto/All tabs: the other tabs only ever show a typed search.
  const cryptoView = !props.constraint && (asset === "" || asset === "crypto");
  const request = (after: string | null): ContractTypes["instruments.search"]["input"] => ({
    query: query.trim(), limit: 50, cursor: after,
    ...(props.markets?.length ? { market: props.markets } : {}),
    ...(exchange && cryptoView ? { venue: [exchange] } : props.venues?.length ? { venue: props.venues } : {}),
    ...(props.environment ? { environment: props.environment } : {}),
    ...(props.constraint ? { constraint: props.constraint } : {}),
    // The Crypto tab includes the crypto venues' stock tokens and contracts.
    ...(asset ? { assetClass: asset === "crypto" ? ["crypto", "tokenized_equity"] : [asset] } : {}),
    ...(product ? { marketType: product } : {}),
  } as ContractTypes["instruments.search"]["input"]);
  useEffect(() => {
    if (!cryptoView) return;
    let closed = false;
    setBrowsing(true);
    setBrowseError(null);
    void browseCall.current({}).then(answer => { if (!closed) setBrowse(answer.venues); },
      (failure: unknown) => { if (!closed) setBrowseError(failure instanceof Error ? failure.message : String(failure)); })
      .finally(() => { if (!closed) setBrowsing(false); });
    // Another tab's groups are not loaded here; leaving this one drops its loading state with it.
    return () => { closed = true; setBrowsing(false); };
  }, [cryptoView, retry, channelVersion]);
  // A channel can drop the exchange being filtered on: a filter that no longer names a group resets to every exchange.
  useEffect(() => {
    if (browse && exchange && !browse.some(venue => venue.venueId === exchange)) setExchange("");
  }, [browse, exchange]);
  useEffect(() => {
    const id = ++latest.current;
    setActive(null); setError(null);
    if (!query.trim()) { setResults([]); setStates([]); setCursor(null); setLoading(false); return; }
    setLoading(true);
    const timer = setTimeout(async () => {
      try {
        const page = await search.current(request(null));
        if (latest.current !== id) return;
        setResults(page.results); setStates(page.venues); setCursor(page.nextCursor);
      } catch (failure) {
        if (latest.current === id) setError(failure instanceof Error ? failure.message : String(failure));
      } finally { if (latest.current === id) setLoading(false); }
    }, 120);
    return () => clearTimeout(timer);
  }, [query, asset, product, exchange, retry, channelVersion, props.markets, props.venues, props.environment, props.constraint]);
  const more = async () => {
    const id = latest.current;
    try {
      const page = await search.current(request(cursor));
      if (latest.current !== id) return;
      setResults(value => [...value, ...page.results]); setCursor(page.nextCursor);
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
  };
  // The product-type and exchange filters narrow the groups; the select's options keep the ranking's order.
  const shown = !query.trim() && cryptoView
    ? productGroups(browse ?? [], product).filter(venue => !exchange || venue.venueId === exchange) : [];
  const rows: Row[] = query.trim() ? results.map(result => ({ instrument: result.instrument, result }))
    : shown.flatMap(venue => venue.instruments.map(instrument => ({ instrument })));
  // The groups themselves are shown even with no rows: an exchange that is still warming or failed is its own
  // section with its own message, never a blank window with nothing under the filters.
  const groupsShown = !query.trim() && shown.length > 0;
  const nothingLoaded = groupsShown && !browsing && shown.every(venue => venue.problem !== null || venue.instruments.length === 0);
  useEffect(() => { if (active) list.current?.querySelector(`[id="${listId}-${active}"]`)?.scrollIntoView({ block: "nearest" }); }, [active, listId]);
  const allowed = props.constraint ? new Set(props.constraint.products) : null;
  const renderRow = ({ instrument, result }: Row) => {
    const id = instrument.instrumentId;
    return <div key={id} className="market-search-item">
      <div className="market-search-row" data-active={id === active || undefined} data-current={id === props.currentInstrumentId || undefined}>
        <TxButton id={`${listId}-${id}`} role="option" aria-selected={id === active} aria-current={id === props.currentInstrumentId || undefined} className="market-search-select" variant="quiet"
          onClick={() => onSelected(instrument, null)} onFocus={() => setActive(id)}>
          <span className="market-search-symbol" title={instrument.displaySymbol}><Matched text={instrument.displaySymbol} query={query} /></span>
          <span className="market-search-name" title={instrument.name ?? instrument.base ?? instrument.symbol}>
            {instrument.name ?? instrument.base ?? instrument.symbol}
            {result?.formerCode && <small>{(result.formerCode.until ? t(" · former code {code}, until {until}", { code: result.formerCode.code, until: dateOf(result.formerCode.until) }) : t(" · former code {code}", { code: result.formerCode.code }))}</small>}
          </span>
          <span className="market-search-kind"><TxTag tone="muted">{kindLabel(instrument)}</TxTag>{instrument.retiredAt || instrument.delistedAt ? <TxTag tone="muted">{instrument.identityVersion === 2 ? t("Delisted") : t("Retired")}</TxTag> : null}</span>
          <span className="market-search-venue">{result?.local && <><small>{t("Local data")}</small>{" "}</>}{instrument.venueName}</span>
        </TxButton>
        {props.callerActions?.map(action => {
          const on = action.activeInstrumentIds?.includes(id);
          return <TxIconButton key={action.id} size="sm" label={`${action.label} ${instrument.displaySymbol}`} icon="plus"
            aria-pressed={on} tone={on ? "active" : "default"} onClick={() => onCallerAction?.(action, instrument)} />;
        })}
      </div>
      {result?.series.map(item => <div key={item.series.seriesId} className="market-search-row market-search-series">
        <TxButton className="market-search-select" variant="quiet" onClick={() => onSelected(instrument, item.series)}>
          <span className="tx-code">{instrument.displaySymbol}</span><span>{item.label}</span><span /><span />
        </TxButton>
      </div>)}
    </div>;
  };
  return <div data-market-search="" className="market-search">
    <TxSearch value={query} onValueChange={setQuery} autoFocus={autoFocus} placeholder={props.placeholder ?? t("Search instruments")} aria-label={t("Search instruments")}
      role="combobox" aria-autocomplete="list" aria-expanded={rows.length > 0 || groupsShown} aria-controls={listId}
      aria-activedescendant={active ? `${listId}-${active}` : undefined}
      onKeyDown={event => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          if (!rows.length) return;
          const index = rows.findIndex(item => item.instrument.instrumentId === active);
          const step = event.key === "ArrowDown" ? 1 : -1;
          setActive(rows[index < 0 ? (step > 0 ? 0 : rows.length - 1) : (index + step + rows.length) % rows.length].instrument.instrumentId);
        } else if (event.key === "Enter") {
          const chosen = rows.find(item => item.instrument.instrumentId === active) ?? (query.trim() ? rows[0] : undefined);
          if (chosen) { event.preventDefault(); onSelected(chosen.instrument, null); }
        } else if (event.key === "Escape") onClosed?.();
      }} />
    {!props.constraint && <TxTabs value={asset} options={assets} onChange={setAsset} />}
    {cryptoView && <div className="market-search-filters">
      <TxSelect value={product} aria-label={t("Product type")} onChange={event => setProduct(event.target.value)}>
        <option value="">{t("All products")}</option>
        {Object.entries(products).filter(([id]) => !allowed || allowed.has(id as "spot")).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </TxSelect>
      <TxSelect value={exchange} aria-label={t("Exchange")} onChange={event => setExchange(event.target.value)}>
        <option value="">{t("All exchanges")}</option>
        {(browse ?? []).map(venue => <option key={venue.venueId} value={venue.venueId}>{venue.venueName}</option>)}
      </TxSelect>
    </div>}
    <CatalogFeedback states={states} onRetry={() => setRetry(value => value + 1)} />
    {loading && !rows.length && <div className="tx-search-loading"><TxSkeleton width="70%" /></div>}
    {cryptoView && browse === null && (browsing || !query.trim()) && !browseError &&
      <div className="tx-search-loading" role="status" aria-label={t("Loading…")}>{[0, 1, 2].map(index => <TxSkeleton key={index} width={`${80 - index * 12}%`} />)}</div>}
    {cryptoView && !query.trim() && browseError && <div role="alert" className="tx-error">{browseError} <TxButton size="sm" variant="quiet" onClick={() => setRetry(value => value + 1)}>{t("Retry")}</TxButton></div>}
    {nothingLoaded && <div role="alert" className="market-search-source-error tx-hint">
      <span>{t("Couldn't load")}</span>
      <TxButton size="sm" variant="quiet" onClick={() => setRetry(value => value + 1)}>{t("Retry")}</TxButton>
    </div>}
    {error && <div role="alert" className="tx-error">{error} <TxButton size="sm" variant="quiet" onClick={() => setRetry(value => value + 1)}>{t("Retry")}</TxButton></div>}
    {!query.trim() && (!cryptoView || (!browsing && shown.length === 0)) && <TxEmpty title={t("Search for a symbol")} text={t("Type a code or a name, such as BTCUSDT, AAPL or 00700.")} />}
    {!loading && !error && query.trim() && !results.length && !states.some(item => item.state !== "ready") && <TxEmpty title={t("No matches")} text={t("Nothing matches \"{query}\".", { query: query.trim() })} />}
    {(rows.length > 0 || groupsShown) && <div ref={list} id={listId} role="listbox" aria-label={query.trim() ? t("Instruments") : t("Exchanges")} className="market-search-results">
      {query.trim() ? results.map(result => renderRow({ instrument: result.instrument, result }))
        : shown.map(venue => <div key={venue.venueId} className="market-search-venue-group">
          <div className="market-search-venue-header tx-hint" role="presentation"
            style={{ display: "flex", justifyContent: "space-between", gap: "var(--tx-space-2)", padding: "var(--tx-space-2) 0 var(--tx-space-1)", borderBottom: "1px solid var(--tx-line)", fontWeight: "var(--tx-weight-strong)" }}>
            <span>{venue.venueName}</span>
            {venue.volume !== null && <span className="tx-num" title={t("24h volume")}>{compactVolume(venue.volume)}</span>}
          </div>
          {venue.problem
            ? <p role="alert" className="market-search-source-error tx-hint">{venue.problem.message}</p>
            : venue.instruments.length
              ? venue.instruments.map(instrument => renderRow({ instrument }))
              : <p role="status" className="tx-hint">{t("Nothing here")}</p>}
        </div>)}
      {query.trim() && cursor !== null && <TxButton size="sm" variant="quiet" onClick={() => void more()}>{t("More matches")}</TxButton>}
    </div>}
  </div>;
}
