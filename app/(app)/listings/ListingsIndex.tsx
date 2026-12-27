"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { downloadFile, listingsToCsv, listingsToJson } from "@/lib/export";
import { formatPrice } from "@/lib/format";
import { readyToPost } from "@/lib/item-filters";
import {
  SORT_OPTIONS,
  STATUS_TABS,
  canDelete,
  conditionText,
  countByStatus,
  indexQueryString,
  listingPrice,
  listingStatus,
  matchesSearch,
  parseIndexQuery,
  sortListings,
  statusDetail,
  type IndexQuery,
  type SortKey,
} from "@/lib/listing-status";
import type { ItemView } from "@/lib/types";
import { useLister } from "../lister-context";
import { BulkEdits } from "./BulkEdits";
import { ListingCounts, ReconnectForViews, useEngagement } from "./Engagement";
import { MarketplaceChips, StatusPill, Thumb } from "./badges";

const PAGE_SIZE = 50;

const updatedLabel = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

export function ListingsIndex() {
  const lister = useLister();
  const { items, ebayConnected, notices } = lister;
  const router = useRouter();
  const query = parseIndexQuery(useSearchParams());
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [page, setPage] = useState(0);

  // The search box is driven by local state, not the URL: `router.replace`
  // runs as a transition, and `useSearchParams` (hence `query.q`) only
  // updates once it settles, which drops keystrokes on a slow connection.
  // Typing updates `q` immediately and mirrors it to the URL with
  // `history.replaceState` (Next keeps `useSearchParams` in sync with that,
  // with no server round trip). `urlQRef` tracks what we last wrote so an
  // outside change to `q` (the "Show all listings" button, a sidebar link)
  // is told apart from our own echo and pulled into local state.
  const [q, setQLocal] = useState(query.q);
  const urlQRef = useRef(query.q);
  useEffect(() => {
    if (query.q !== urlQRef.current) {
      urlQRef.current = query.q;
      setQLocal(query.q);
    }
  }, [query.q]);

  const setQuery = (patch: Partial<IndexQuery>) => {
    const next = { ...query, q, ...patch };
    urlQRef.current = next.q;
    setQLocal(next.q); // e.g. "Show all listings" clears q; reflect it now, don't wait on the navigation.
    const qs = indexQueryString(next);
    setPage(0);
    // A different filter shows different rows; don't act on hidden ones.
    if (next.status !== query.status || next.q !== q) setSelected(new Set());
    router.replace(qs ? `/listings?${qs}` : "/listings", { scroll: false });
  };

  const setSearch = (value: string) => {
    setQLocal(value);
    urlQRef.current = value;
    setPage(0);
    setSelected(new Set());
    const qs = indexQueryString({ ...query, q: value });
    window.history.replaceState(null, "", qs ? `/listings?${qs}` : "/listings");
  };

  const counts = countByStatus(items);
  const visible = sortListings(
    items.filter(
      (i) =>
        (query.status === "all" || listingStatus(i) === query.status) &&
        matchesSearch(i, q),
    ),
    query.sort,
  );
  const lastPage = Math.max(0, Math.ceil(visible.length / PAGE_SIZE) - 1);
  const current = Math.min(page, lastPage);
  const rows = visible.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE);
  const engagement = useEngagement(ebayConnected, rows);

  // Everything that can go to eBay: the Ready tab, plus failed posts with
  // nothing to fix (they sit under Needs attention) that can go again.
  const ready = items.filter(readyToPost);
  const readyNew = ready.filter((i) => i.stage === "ready").length;
  const readyRetry = ready.length - readyNew;
  const postAllLabel = !readyRetry
    ? `Post all ${readyNew} ready`
    : !readyNew
      ? `Retry ${readyRetry} failed post${readyRetry === 1 ? "" : "s"}`
      : `Post all ${readyNew} ready + retry ${readyRetry} failed`;
  const selectable = (i: ItemView) => canDelete(i) || readyToPost(i);
  // Only rows the current filter shows count as selected, even if a listing
  // moved out of the filter (e.g. it started posting) after it was ticked.
  const chosen = visible.filter((i) => selected.has(i.id));
  const chosenReady = chosen.filter(readyToPost);
  const chosenDeletable = chosen.filter(canDelete);
  const pageSelectable = rows.filter(selectable);
  const allOnPage = pageSelectable.length > 0 && pageSelectable.every((i) => selected.has(i.id));

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const toggleAll = () =>
    setSelected((prev) => {
      const next = new Set(prev);
      for (const i of pageSelectable) {
        if (allOnPage) next.delete(i.id);
        else next.add(i.id);
      }
      return next;
    });

  const removeOne = async (i: ItemView) => {
    if (!window.confirm(`Delete ${i.sku}? Its photos go back to the inbox.`)) return;
    await lister.deleteItem(i.id);
  };
  const removeChosen = async () => {
    const n = chosenDeletable.length;
    if (!window.confirm(`Delete ${n} listing${n === 1 ? "" : "s"}? Their photos go back to the inbox.`)) return;
    await lister.deleteItems(chosenDeletable.map((i) => i.id));
    setSelected(new Set());
  };
  const postChosen = () => {
    void lister.postAll(chosenReady.map((i) => i.id));
    setSelected(new Set());
  };

  const title = (i: ItemView) => i.listing?.title || i.name;
  const note = (i: ItemView) => notices[i.id] ?? statusDetail(i);

  return (
    <div className="page">
      <header className="page-head">
        <h1>Listings</h1>
        {ebayConnected && ready.length > 0 && (
          <div className="page-actions">
            <button type="button" className="btn btn-ghost" onClick={() => void lister.postAll(ready.map((i) => i.id))}>
              {postAllLabel}
            </button>
          </div>
        )}
      </header>
      {engagement?.reconnect && <ReconnectForViews />}

      {lister.optionsError && (
        <p className="note note-error">
          eBay policies: {lister.optionsError}{" "}
          <button type="button" className="btn-ghost" onClick={lister.reloadOptions}>
            Retry
          </button>
        </p>
      )}

      <div className="index-toolbar">
        <label className="search-field">
          <span className="sr-only">Search listings</span>
          <input
            type="search"
            placeholder="Search SKU, title, brand, location…"
            value={q}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <label className="sort-field">
          Sort{" "}
          <select value={query.sort} onChange={(e) => setQuery({ sort: e.target.value as SortKey })}>
            {SORT_OPTIONS.map((o) => (
              <option key={o.id} value={o.id}>{o.label}</option>
            ))}
          </select>
        </label>
        <div className="view-toggle" role="group" aria-label="View">
          <button type="button" aria-pressed={query.view === "table"} onClick={() => setQuery({ view: "table" })}>
            Table
          </button>
          <button type="button" aria-pressed={query.view === "grid"} onClick={() => setQuery({ view: "grid" })}>
            Grid
          </button>
        </div>
      </div>

      <div className="status-tabs" role="group" aria-label="Filter by status">
        {STATUS_TABS.map((t) => (
          <button key={t.id} type="button" aria-pressed={query.status === t.id} onClick={() => setQuery({ status: t.id })}>
            {t.label} <span className="nav-count">{counts[t.id]}</span>
          </button>
        ))}
      </div>

      {chosen.length > 0 && (
        <div className="bulk-bar" role="region" aria-label="Selected listings">
          <strong>{chosen.length} selected</strong>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!chosenReady.length || !ebayConnected}
            title={!ebayConnected ? "Connect eBay in Settings first" : undefined}
            onClick={postChosen}
          >
            Post {chosenReady.length} to eBay
          </button>
          <button
            type="button"
            className="btn btn-ghost danger"
            disabled={!chosenDeletable.length}
            onClick={() => void removeChosen()}
          >
            Delete {chosenDeletable.length}
          </button>
          <BulkEdits items={chosen} />
          <button type="button" className="btn-ghost" onClick={() => setSelected(new Set())}>
            Clear
          </button>
        </div>
      )}

      {items.length === 0 ? (
        <div className="empty-state">
          <h2>No listings yet</h2>
          <p>Add photos and the server sorts them into listings.</p>
        </div>
      ) : visible.length === 0 ? (
        <div className="empty-state">
          <p>No listings match.</p>
          <button type="button" className="btn btn-ghost" onClick={() => setQuery({ status: "all", q: "" })}>
            Show all listings
          </button>
        </div>
      ) : query.view === "grid" ? (
        <ul className="listing-grid">
          {rows.map((i) => (
            <li key={i.id} className="listing-tile" data-sku={i.sku} data-stage={i.stage}>
              <Link href={`/listings/${i.id}`} className="tile-link">
                <Thumb item={i} size="lg" />
                <span className="mono">{i.sku}</span>
                <strong>{title(i)}</strong>
                <span>{formatPrice(listingPrice(i))}</span>
              </Link>
              <StatusPill item={i} engagement={engagement} />
              <ListingCounts item={i} data={engagement} />
              <MarketplaceChips item={i} />
              {note(i) && <small className="row-note">{note(i)}</small>}
            </li>
          ))}
        </ul>
      ) : (
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>
                  <input type="checkbox" aria-label="Select all shown" checked={allOnPage} disabled={!pageSelectable.length} onChange={toggleAll} />
                </th>
                <th><span className="sr-only">Photo</span></th>
                <th>SKU</th>
                <th>Title</th>
                <th className="num">Price</th>
                <th className="hide-sm">Condition</th>
                <th>Marketplaces</th>
                <th>Status</th>
                <th className="hide-sm">Updated</th>
                <th><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((i) => (
                <tr key={i.id} data-sku={i.sku} data-stage={i.stage}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`Select ${i.sku}`}
                      disabled={!selectable(i)}
                      checked={selected.has(i.id)}
                      onChange={() => toggle(i.id)}
                    />
                  </td>
                  <td><Thumb item={i} /></td>
                  <td className="mono">{i.sku}</td>
                  <td className="title-cell">
                    <Link href={`/listings/${i.id}`} className="row-title">{title(i)}</Link>
                    <ListingCounts item={i} data={engagement} />
                    {note(i) && <small className="row-note">{note(i)}</small>}
                    {i.locationNote && <small className="row-meta">📍 {i.locationNote}</small>}
                  </td>
                  <td className="num">{formatPrice(listingPrice(i))}</td>
                  <td className="hide-sm">{conditionText(i)}</td>
                  <td><MarketplaceChips item={i} /></td>
                  <td><StatusPill item={i} engagement={engagement} /></td>
                  <td className="hide-sm">{updatedLabel(i.updatedAt)}</td>
                  <td className="row-actions">
                    <Link href={`/listings/${i.id}`} aria-label={`Edit ${i.sku}`}>Edit</Link>
                    {canDelete(i) && (
                      <button type="button" className="btn-ghost danger" aria-label={`Delete ${i.sku}`} onClick={() => void removeOne(i)}>
                        Delete
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {visible.length > PAGE_SIZE && (
        <div className="pager">
          <button type="button" className="btn btn-ghost" disabled={current === 0} onClick={() => setPage(current - 1)}>
            Previous
          </button>
          <span>
            {current * PAGE_SIZE + 1}–{Math.min(visible.length, (current + 1) * PAGE_SIZE)} of {visible.length}
          </span>
          <button type="button" className="btn btn-ghost" disabled={current >= lastPage} onClick={() => setPage(current + 1)}>
            Next
          </button>
        </div>
      )}

      {items.some((i) => i.listing) && (
        <div className="result-actions">
          <button type="button" className="btn btn-ghost" onClick={() => downloadFile("ebay-listings.csv", listingsToCsv(items), "text/csv")}>
            Download CSV
          </button>
          <button type="button" className="btn btn-ghost" onClick={() => downloadFile("ebay-listings.json", listingsToJson(items), "application/json")}>
            Download JSON
          </button>
        </div>
      )}
    </div>
  );
}
