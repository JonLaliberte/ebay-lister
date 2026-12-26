"use client";

import { useState } from "react";
import { LockToggle } from "@/app/LockToggle";
import type { ItemActions, RewriteApplied } from "@/app/item-actions";
import { EBAY_TITLE_LIMIT as TITLE_LIMIT } from "@/lib/titleOptimizer";
import type { ItemView } from "@/lib/types";
import { ItemDetails } from "./ItemDetails";
import { PoliciesPanel } from "./PoliciesPanel";
import { PricePanel } from "./PricePanel";

interface ListingEditorProps {
  item: ItemView;
  actions: ItemActions;
  soldComps: boolean; // new sold-price checks are set up on the server
  ebayMarketplaceId: string;
}

// The last rewrite: the text it replaced and the text it saved.
type RewriteUndo = Pick<RewriteApplied, "before" | "after">;

export function ListingEditor({ item, actions, soldComps, ebayMarketplaceId }: ListingEditorProps) {
  const [rewriting, setRewriting] = useState(false);
  const [rewriteNote, setRewriteNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [undo, setUndo] = useState<RewriteUndo | null>(null);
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

  // The fieldset is display: contents, so its cards space out as the main
  // column's own (globals.css .listing-editor).
  const locked = item.stage === "posted" || item.stage === "posting";
  return (
    <>
    <fieldset className="listing-editor" disabled={locked}>
    <section className="card listing-card o-listing" aria-labelledby={`listing-${item.id}`}>
      <h2 id={`listing-${item.id}`} className="card-title">Listing</h2>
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
          rows={8}
        />
      </div>

      <div className="rewrite-row">
        <button
          type="button"
          className="btn btn-ghost btn-sm"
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
          <button type="button" className="btn btn-ghost btn-sm" onClick={undoRewrite}>
            Undo rewrite
          </button>
        )}
        {rewriteNote && (
          <span className={rewriteNote.ok ? "rewrite-note" : "rewrite-note error"} role="status">
            {rewriteNote.text}
          </span>
        )}
      </div>
    </section>
    <PricePanel item={item} actions={actions} soldComps={soldComps} ebayMarketplaceId={ebayMarketplaceId} />
    <ItemDetails item={item} actions={actions} />
    </fieldset>
    {/* Outside the fieldset so Change still opens on a posted listing, to
        show the saved policies; the panel disables its own controls. */}
    <PoliciesPanel item={item} actions={actions} locked={locked} />
    </>
  );
}
