"use client";

import { useState } from "react";
import type { ItemActions } from "@/app/item-actions";
import { LockToggle } from "@/app/LockToggle";
import { buildEbaySearchLinks } from "@/lib/ebay/search-links";
import { describePriceBasis, marketPriceSuggestion } from "@/lib/pricing";
import type { ItemView, ListingResult } from "@/lib/types";

function priceToInput(value: ListingResult["suggested_price"]): string {
  const n = typeof value === "string" ? parseFloat(value) : value;
  return n === undefined || Number.isNaN(n) ? "" : String(n);
}

const money = (n: number) => `$${n.toFixed(2)}`;
const range = (low?: number, high?: number) => `$${low?.toFixed(0)}–$${high?.toFixed(0)}`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
// "9 Jan": the year only when it isn't this year.
function shortDate(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }) });
}
const shipping = (s?: number) => (s === undefined ? "unknown shipping" : `${money(s)} shipping`);

// The price, the market suggestion, and the sold and active comparables that
// back it, each with its own re-check and sources.
// soldComps: whether sold-price checks are set up on the server.
export function PricePanel({ item, actions, soldComps, ebayMarketplaceId, liveDraft }: {
  item: ItemView;
  actions: ItemActions;
  soldComps: boolean;
  ebayMarketplaceId: string;
  liveDraft?: boolean;
}) {
  // A second click would use another monthly search.
  const [checkingSold, setCheckingSold] = useState(false);
  const [recheckingActive, setRecheckingActive] = useState(false);
  const [error, setError] = useState("");
  const listing = item.listing;
  if (!listing) return null;
  const { onEdit } = actions;
  const ebaySearchLinks = buildEbaySearchLinks(listing, ebayMarketplaceId);
  const priceNum =
    typeof listing.suggested_price === "string" ? parseFloat(listing.suggested_price) : listing.suggested_price;
  // Publishing refuses a missing/zero price, so flag it.
  const priceMissing = priceNum === undefined || Number.isNaN(priceNum) || priceNum <= 0;
  const use = (price: number) => onEdit(item.id, { suggested_price: price });

  const sold = item.soldComps;
  const active = item.comps;
  const soldMedian = sold?.ok ? sold.median : undefined;
  const activeMedian = active?.ok ? active.median : undefined;
  const soldPrice = soldMedian !== undefined ? (sold!.listPrice ?? soldMedian) : undefined;
  const activePrice = activeMedian !== undefined ? (active!.listPrice ?? activeMedian) : undefined;
  // The top line only says something the rows don't: a price that is neither
  // median (the storewide markup). Its row then leaves its Use button to it.
  const suggestion = marketPriceSuggestion(item);
  const showSuggestion =
    suggestion !== null && suggestion.price !== soldMedian && suggestion.price !== activeMedian;
  const ownUse = (basis: "sold" | "active") => !(showSuggestion && suggestion?.basis === basis);
  // A saved check stays visible even if SoldComps is no longer set up.
  const canCheckSold = soldComps && (item.stage === "ready" || item.stage === "post_error" || item.stage === "posted");
  const bestOffers = sold?.sources.filter((s) => s.bestOffer).length ?? 0;

  const checkSold = async () => {
    setCheckingSold(true);
    try {
      await actions.onCheckSoldPrices(item.id);
    } finally {
      setCheckingSold(false);
    }
  };
  const recheckActive = async () => {
    setRecheckingActive(true);
    setError("");
    try {
      await actions.onRecheckPrices(item.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRecheckingActive(false);
    }
  };
  const soldCheckLabel = `${sold ? "Re-check" : "Check"} sold prices (uses 1 of your${sold?.usage ? ` ${sold.usage.limit}` : ""} monthly searches)`;

  return (
    <section className="card price-card o-price">
      <h2 className="card-title">Price</h2>
      <div className="price-top">
        <div className={`field price-field${priceMissing ? " needs-attention" : ""}`}>
          <div className="field-head">
            <label className="k" htmlFor={`price-${item.id}`}>Price</label>
            <LockToggle group={item} field="suggested_price" onGroupEdit={actions.onGroupEdit} />
          </div>
          <div className="price-input">
            <span aria-hidden="true">$</span>
            <input
              id={`price-${item.id}`}
              type="number"
              min="0"
              step="0.01"
              inputMode="decimal"
              value={priceToInput(listing.suggested_price)}
              onChange={(e) =>
                onEdit(item.id, { suggested_price: e.target.value === "" ? "" : Number(e.target.value) })
              }
            />
          </div>
        </div>
        {showSuggestion && suggestion && (
          <p className="price-suggestion">
            Suggested <b>{money(suggestion.price)}</b>, {describePriceBasis(suggestion)}
            {priceNum !== suggestion.price && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => use(suggestion.price)}>
                Use {money(suggestion.price)}
              </button>
            )}
          </p>
        )}
      </div>
      {priceMissing && (
        <p className="size-warning" role="alert">⚠️ No price yet. Set a price before posting.</p>
      )}
      {ebaySearchLinks && (
        <div className="price-search-links">
          <a href={ebaySearchLinks.active} target="_blank" rel="noreferrer">See active on eBay</a>
          <a href={ebaySearchLinks.sold} target="_blank" rel="noreferrer">See sold on eBay</a>
        </div>
      )}

      {liveDraft && <p className="help">Confirm or discard your edits before checking prices.</p>}
      <div className="comps">
        {(sold || canCheckSold) && (
          <div className="comp">
            <div className="comp-name">Sold<span>last {sold?.days ?? 90} days</span></div>
            <div className="comp-stats" title={sold?.basis}>
              {sold?.ok && soldMedian !== undefined ? (
                <>
                  {plural(sold.count, "sale")} · {range(sold.low, sold.high)} ·{" "}
                  <b>median {money(soldMedian)}</b>
                </>
              ) : sold ? (
                "No matching sales to price from."
              ) : (
                "Not checked yet."
              )}
            </div>
            {soldPrice !== undefined && ownUse("sold") && priceNum !== soldPrice && (
              <button type="button" className="btn btn-ghost btn-sm comp-use" onClick={() => use(soldPrice)}>
                Use {money(soldPrice)}
              </button>
            )}
            <div className="comp-meta">
              {sold && (
                <span title={`Searched “${sold.query}”`}>
                  Checked {shortDate(sold.checkedAt)}
                  {sold.usage ? ` · ${sold.usage.used}/${sold.usage.limit} searches` : ""}
                </span>
              )}
              {canCheckSold && (
                <button
                  type="button"
                  className="link-button"
                  aria-label={soldCheckLabel}
                  title={soldCheckLabel}
                  disabled={liveDraft || checkingSold}
                  onClick={() => void checkSold()}
                >
                  {checkingSold ? "Checking sold prices…" : sold ? "Re-check" : "Check sold prices"}
                </button>
              )}
            </div>
            {!!sold?.sources.length && (
              <details className="comp-sources">
                <summary>
                  {plural(sold.sources.length, "sale")}
                  {bestOffers ? ` (${plural(bestOffers, "best offer")}, left out of the range)` : ""}
                </summary>
                <p className="help">Searched “{sold.query}”.</p>
                <ul>
                  {sold.sources.map((s) => (
                    <li key={s.id}>
                      <a href={s.url} target="_blank" rel="noreferrer">{s.title}</a>
                      <span>
                        {s.soldDate ?? "date unknown"} · {money(s.price)} + {shipping(s.shipping)}
                        {s.bestOffer && " · best offer"}
                        {s.auction && " · auction"}
                      </span>
                    </li>
                  ))}
                </ul>
                <p className="help">
                  A best offer shows the asking price (eBay hides the accepted amount). Verify identity,
                  condition and accessories.
                </p>
              </details>
            )}
          </div>
        )}

        <div className="comp">
          <div className="comp-name">Asking now<span>active listings</span></div>
          <div className="comp-stats" title={active?.basis}>
            {active?.ok && activeMedian !== undefined ? (
              <>
                {plural(active.count, "listing")} · {range(active.low, active.high)} ·{" "}
                <b>median {money(activeMedian)}</b>
              </>
            ) : item.compsStatus === "loading" ? (
              "Checking on the server…"
            ) : item.compsStatus === "unavailable" ? (
              "Not available. The AI price is an unverified estimate."
            ) : (
              "Not checked yet."
            )}
          </div>
          {activePrice !== undefined && ownUse("active") && priceNum !== activePrice && (
            <button type="button" className="btn btn-ghost btn-sm comp-use" onClick={() => use(activePrice)}>
              Use {money(activePrice)}
            </button>
          )}
          <div className="comp-meta">
            {active?.checkedAt && <span title={`Searched “${active.query}”`}>Checked {shortDate(active.checkedAt)}</span>}
            {item.compsStatus === "stale" && <span className="stale-tag">Stale: listing changed since</span>}
            <button
              type="button"
              className="link-button"
              aria-label="Re-check comparable asking prices"
              disabled={liveDraft || recheckingActive || item.compsStatus === "loading"}
              onClick={() => void recheckActive()}
            >
              {recheckingActive ? "Checking…" : active ? "Re-check" : "Check asking prices"}
            </button>
          </div>
          {error && <p className="note note-error" role="alert">{error}</p>}
          {!!active?.sources?.length && (
            <details className="comp-sources">
              <summary>{plural(active.sources.length, "listing")}</summary>
              <p className="help">
                Searched “{active.query}”{active.matchBasis ? ` · ${active.matchBasis}` : ""}.
              </p>
              <ul>
                {active.sources.map((s) => (
                  <li key={s.id}>
                    <a href={s.url} target="_blank" rel="noreferrer">{s.title}</a>
                    <span>{money(s.price)} + {shipping(s.shipping)}</span>
                  </li>
                ))}
              </ul>
              <p className="help">Asking prices are not sold prices. Verify identity, condition and accessories.</p>
            </details>
          )}
        </div>
      </div>
    </section>
  );
}
