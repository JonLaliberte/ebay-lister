"use client";

import { useState } from "react";
import { DraftControls } from "@/app/DraftControls";
import { LockToggle } from "@/app/LockToggle";
import type { ItemActions, RewriteApplied } from "@/app/item-actions";
import { SIZE_REQUIRED_CATEGORIES } from "@/lib/categories";
import { CONDITIONS } from "@/lib/format";
import { describePriceBasis, marketPriceSuggestion } from "@/lib/pricing";
import { EBAY_TITLE_LIMIT as TITLE_LIMIT } from "@/lib/titleOptimizer";
import type { ItemView, ListingResult, PhotoView } from "@/lib/types";

function priceToInput(value: ListingResult["suggested_price"]): string {
  const n = typeof value === "string" ? parseFloat(value) : value;
  return n === undefined || Number.isNaN(n) ? "" : String(n);
}

interface ListingEditorProps {
  item: ItemView;
  photoById: (id: string) => PhotoView | undefined;
  actions: ItemActions;
  soldComps: boolean; // new sold-price checks are set up on the server
}

// The last rewrite: the text it replaced and the text it saved.
type RewriteUndo = Pick<RewriteApplied, "before" | "after">;

export function ListingEditor({ item, photoById, actions, soldComps }: ListingEditorProps) {
  const [rewriting, setRewriting] = useState(false);
  const [rewriteNote, setRewriteNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [undo, setUndo] = useState<RewriteUndo | null>(null);
  // A second click would use another monthly search.
  const [checkingSold, setCheckingSold] = useState(false);
  const listing = item.listing;
  if (!listing) return null;
  const { onEdit, onBlurSave } = actions;
  const compCount = item.comps?.ok ? (item.comps.sources?.length ?? 0) : 0;
  const textLocked =
    (item.lockedFields ?? []).includes("title") &&
    (item.lockedFields ?? []).includes("description");

  const rewriteFromComps = async () => {
    setRewriting(true);
    setRewriteNote(null);
    try {
      const r = await actions.onRewriteWithComps(item.id);
      setUndo({ before: r.before, after: r.after });
      setRewriteNote({
        ok: true,
        text: `Rewritten using ${r.references} comparable listing${r.references === 1 ? "" : "s"}. Check it before posting.`,
      });
    } catch (e) {
      setRewriteNote({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setRewriting(false);
    }
  };

  // Undo only while the rewrite is still what's there: once the title or
  // description changes (here or in another tab), undoing would overwrite it.
  const canUndo =
    undo !== null &&
    listing.title === undo.after.title &&
    listing.description === undo.after.description;

  const undoRewrite = () => {
    if (!undo || !canUndo) return;
    onEdit(item.id, undo.before);
    onBlurSave(item.id);
    setUndo(null);
    setRewriteNote(null);
  };
  const titleLen = listing.title?.length ?? 0;
  const lock = (field: string) => (
    <LockToggle group={item} field={field} onGroupEdit={actions.onGroupEdit} />
  );
  // Brand is also the Brand specific; a typed brand is the seller's, not the AI's.
  const editBrand = (brand: string) => {
    const specifics = { ...listing.item_specifics };
    if (brand.trim()) specifics.Brand = brand;
    else delete specifics.Brand;
    const { Brand: _e, ...evidence } = listing.evidence ?? {};
    const { Brand: _p, ...evidencePhotoIds } = listing.evidencePhotoIds ?? {};
    const { Brand: _s, ...estimates } = listing.estimates ?? {};
    onEdit(item.id, { brand, item_specifics: specifics, evidence, evidencePhotoIds, estimates });
  };

  // eBay's size standardization blocks apparel/footwear listings that are
  // missing a Size, so flag those for the seller before they post.
  const sizeRequired = SIZE_REQUIRED_CATEGORIES.has(listing.category ?? "");
  const sizeMissing = sizeRequired && !(listing.size ?? "").trim();

  // Publishing refuses a missing/zero price, so flag it the same way.
  const priceNum =
    typeof listing.suggested_price === "string"
      ? parseFloat(listing.suggested_price)
      : listing.suggested_price;
  const priceMissing =
    priceNum === undefined || Number.isNaN(priceNum) || priceNum <= 0;

  const suggestion = marketPriceSuggestion(item);
  const sold = item.soldComps;
  // A saved check stays visible even if SoldComps is no longer set up.
  const canCheckSold = soldComps && (item.stage === "ready" || item.stage === "post_error");
  const checkSold = async () => {
    setCheckingSold(true);
    try {
      await actions.onCheckSoldPrices(item.id);
    } finally {
      setCheckingSold(false);
    }
  };

  return (
    <fieldset
      className="card listing-editor"
      disabled={item.stage === "posted" || item.stage === "posting"}
    >
      <legend className="card-title">Listing</legend>
      <div className="result-field">
        <div className="field-head">
          <label htmlFor={`title-${item.id}`}>
            Title
            <span className={`count${titleLen > TITLE_LIMIT ? " over" : ""}`}>
              {titleLen}/{TITLE_LIMIT}
            </span>
          </label>
          {lock("title")}
        </div>
        <input
          id={`title-${item.id}`}
          type="text"
          className="title-input"
          aria-label="Title"
          value={listing.title}
          readOnly={rewriting}
          onChange={(e) => {
            setUndo(null);
            onEdit(item.id, { title: e.target.value });
          }}
          onBlur={() => onBlurSave(item.id)}
        />
      </div>

      <div className="meta-row">
        <div className={`stat editable${priceMissing ? " needs-attention" : ""}`}>
          <div className="field-head">
            <label className="k" htmlFor={`price-${item.id}`}>Price</label>
            {lock("suggested_price")}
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
                onEdit(item.id, {
                  suggested_price: e.target.value === "" ? "" : Number(e.target.value),
                })
              }
            />
          </div>
          {suggestion && (
            <span className="comps-line price-suggestion">
              Suggested ${suggestion.price.toFixed(2)}, {describePriceBasis(suggestion)}
              {priceNum !== suggestion.price && (
                <>
                  {" · "}
                  <button
                    type="button"
                    className="comps-use"
                    onClick={() => onEdit(item.id, { suggested_price: suggestion.price })}
                  >
                    use it
                  </button>
                </>
              )}
            </span>
          )}
          {item.comps?.ok && item.comps.median !== undefined && (
            <span className="comps-line" title={item.comps.basis}>
              Market: {item.comps.count} similar active listings, $
              {item.comps.low?.toFixed(0)}–${item.comps.high?.toFixed(0)}
              {" · "}
              <button
                type="button"
                className="comps-use"
                onClick={() =>
                  onEdit(item.id, {
                    suggested_price: item.comps!.listPrice ?? item.comps!.median,
                  })
                }
              >
                {/* listPrice = median + the deployment's storewide markup */}
                {item.comps.listPrice !== undefined
                  ? `use $${item.comps.listPrice.toFixed(2)} (median + markup)`
                  : `use median $${item.comps.median.toFixed(2)}`}
              </button>
            </span>
          )}
          {(sold || canCheckSold) && (
            <span className="comps-line" title={sold?.basis}>
              {sold?.ok && sold.median !== undefined ? (
                <>
                  Sold ({sold.days} days): {sold.count} sale{sold.count === 1 ? "" : "s"}, $
                  {sold.low?.toFixed(0)}–${sold.high?.toFixed(0)}
                  {" · "}
                  <button
                    type="button"
                    className="comps-use"
                    onClick={() =>
                      onEdit(item.id, { suggested_price: sold.listPrice ?? sold.median })
                    }
                  >
                    {sold.listPrice !== undefined
                      ? `use $${sold.listPrice.toFixed(2)} (median + markup)`
                      : `use median $${sold.median.toFixed(2)}`}
                  </button>
                </>
              ) : sold ? (
                <>Sold ({sold.days} days): no matching sales to price from.</>
              ) : null}
              {sold && (
                <span className="sold-checked">
                  Checked {new Date(sold.checkedAt).toLocaleDateString()} for “{sold.query}”
                  {sold.usage ? ` · ${sold.usage.used} of ${sold.usage.limit} monthly searches used` : ""}
                  {canCheckSold && " · "}
                </span>
              )}
              {canCheckSold && (
                <button
                  type="button"
                  className="comps-use"
                  disabled={checkingSold}
                  onClick={() => void checkSold()}
                >
                  {checkingSold
                    ? "Checking sold prices…"
                    : `${sold ? "Re-check" : "Check"} sold prices (uses 1 of your${sold?.usage ? ` ${sold.usage.limit}` : ""} monthly searches)`}
                </button>
              )}
            </span>
          )}
        </div>
        <div className="stat editable">
          <div className="field-head">
            <label className="k" htmlFor={`cond-${item.id}`}>Condition</label>
            {lock("condition")}
          </div>
          <select
            id={`cond-${item.id}`}
            value={listing.condition ?? "EXCELLENT"}
            onChange={(e) =>
              onEdit(item.id, { condition: e.target.value, ebay_condition: "" })
            }
          >
            {/* Keep an unexpected model value selectable rather than losing it. */}
            {listing.condition &&
              !CONDITIONS.some((c) => c.value === listing.condition) && (
                <option value={listing.condition}>
                  {listing.condition.replace(/_/g, " ")}
                </option>
              )}
            {CONDITIONS.map((c) => (
              <option key={c.value} value={c.value}>{c.label}</option>
            ))}
          </select>
        </div>
        <div className="stat editable">
          <div className="field-head">
            <label className="k" htmlFor={`brand-${item.id}`}>Brand</label>
            {lock("brand")}
          </div>
          <input
            id={`brand-${item.id}`}
            type="text"
            className="size-input"
            value={listing.brand ?? ""}
            placeholder="Unbranded / unknown"
            onChange={(e) => editBrand(e.target.value)}
            onBlur={() => onBlurSave(item.id)}
          />
        </div>
        {(sizeRequired || listing.size) && (
          <div className={`stat editable${sizeMissing ? " needs-attention" : ""}`}>
            <div className="field-head">
              <label className="k" htmlFor={`size-${item.id}`}>Size</label>
              {lock("size")}
            </div>
            <input
              id={`size-${item.id}`}
              type="text"
              className="size-input"
              value={listing.size ?? ""}
              placeholder={sizeRequired ? "e.g. M, 32x34, 10.5" : "—"}
              onChange={(e) => onEdit(item.id, { size: e.target.value })}
            />
          </div>
        )}
      </div>

      {sizeMissing && (
        <p className="size-warning" role="alert">
          ⚠️ No size found on the tag. eBay blocks apparel listings without a
          standard size — check the photos or measure the item, then fill in
          Size above before posting.
        </p>
      )}
      {priceMissing && (
        <p className="size-warning" role="alert">
          ⚠️ No price yet. Set a price above before posting
          {item.comps?.ok ? " (see the market check under Price)" : ""}.
        </p>
      )}

      <div className="result-field">
        <div className="field-head">
          <label htmlFor={`desc-${item.id}`}>Description</label>
          {lock("description")}
        </div>
        <textarea
          id={`desc-${item.id}`}
          aria-label="Description"
          value={listing.description}
          readOnly={rewriting}
          onChange={(e) => {
            setUndo(null);
            onEdit(item.id, { description: e.target.value });
          }}
          onBlur={() => onBlurSave(item.id)}
          rows={10}
        />
      </div>

      <div className="rewrite-row">
        <button
          type="button"
          onClick={() => void rewriteFromComps()}
          disabled={rewriting || compCount === 0 || textLocked}
          title={
            textLocked
              ? "The title and description are both locked."
              : compCount === 0
              ? "Needs comparable listings from the price check."
              : `Rewrite the title and description using ${compCount} comparable listing${compCount === 1 ? "" : "s"} as references. Facts still come only from this listing.`
          }
        >
          {rewriting ? "Rewriting…" : "✨ Rewrite title & description with comps"}
        </button>
        {canUndo && !rewriting && (
          <button type="button" className="btn-ghost" onClick={undoRewrite}>
            Undo rewrite
          </button>
        )}
        {rewriteNote && (
          <span className={rewriteNote.ok ? "rewrite-note" : "rewrite-note error"} role="status">
            {rewriteNote.text}
          </span>
        )}
      </div>

      <DraftControls
        group={item}
        photoById={photoById}
        onGroupEdit={actions.onGroupEdit}
        onPrepare={actions.onPrepare}
        onRecheckPrices={actions.onRecheckPrices}
        onToggleAnalysis={actions.onToggleAnalysis}
      />
    </fieldset>
  );
}
