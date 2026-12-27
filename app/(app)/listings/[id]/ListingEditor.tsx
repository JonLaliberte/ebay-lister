"use client";

import { listingAdvice } from "@/lib/price-drop";
import { apiJson, apiPost } from "@/lib/api-client";
import { useLister } from "../../lister-context";
import { useState } from "react";
import { LockToggle } from "@/app/LockToggle";
import type { ItemActions, RewriteApplied } from "@/app/item-actions";
import { EBAY_TITLE_LIMIT as TITLE_LIMIT } from "@/lib/titleOptimizer";
import type { ItemView } from "@/lib/types";
import { ItemDetails } from "./ItemDetails";
import { PoliciesPanel } from "./PoliciesPanel";
import { PricePanel } from "./PricePanel";
import { ListingCounts, ReconnectForViews, useEngagement } from "../Engagement";

interface ListingEditorProps {
  item: ItemView;
  actions: ItemActions;
  soldComps: boolean; // new sold-price checks are set up on the server
  ebayMarketplaceId: string;
}

// The last rewrite: the text it replaced and the text it saved.
type RewriteUndo = Pick<RewriteApplied, "before" | "after">;

export function ListingEditor(props: ListingEditorProps) {
  return props.item.stage === "posted" ? <LiveEditor {...props} /> : <Fields {...props} />;
}

interface Preview {
  lowerTo?: number;
  confirmation: string;
  changes: { field: string; from: string; to: string }[];
}

// Live edits stay in this tab until confirmed. Keep the live version from the
// first edit so a background poll cannot silently rebase over another tab.
function LiveEditor(props: ListingEditorProps) {
  const { refresh, ebayConnected } = useLister();
  const engagement = useEngagement(ebayConnected, [props.item]);
  const [draft, setDraft] = useState<ItemView>();
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [updated, setUpdated] = useState(false);
  const item = draft ?? props.item;
  const edit = (patch: Partial<ItemView>) => {
    setDraft({ ...item, ...patch });
    setPreview(undefined);
    setUpdated(false);
    setError("");
  };
  const actions: ItemActions = {
    ...props.actions,
    onEdit: (_, patch) => edit({ listing: { ...item.listing!, ...patch } }),
    onGroupEdit: (_, patch) => edit(patch),
    onBlurSave: () => {},
  };
  const drop = !draft && !preview ? listingAdvice(item, engagement) : null;
  const submit = async (lowerTo?: number) => {
    setUpdated(false);
    setBusy(true);
    setError("");
    try {
      const result = await apiJson<Preview>(apiPost(`/api/items/${item.id}/live`, {
        liveVersion: item.liveVersion, confirm: preview?.confirmation,
        ...(lowerTo !== undefined ? { lowerTo } : { listing: item.listing, shipping: item.shipping }),
      }), "Could not confirm the result. Check the listing on eBay.");
      if (!result.confirmation) throw new Error("Check the listing on eBay before retrying.");
      if (preview) {
        await refresh();
        setDraft(undefined);
        setPreview(undefined);
        setUpdated(true);
      } else {
        setPreview({ ...result, lowerTo });
        if (lowerTo !== undefined) setDraft(item);
      }
    } catch (e) {
      if (lowerTo !== undefined) setDraft(undefined);
      setPreview(undefined);
      setError(e instanceof Error ? e.message : "Check the listing on eBay before retrying.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <section className="card" aria-label="Live listing changes">
        <h2 className="card-title">Live listing</h2>
        {!drop?.traffic && <ListingCounts item={item} data={engagement} />}
        {engagement?.reconnect && <ReconnectForViews />}
        <p className="help">Edits stay on this page until you confirm. Leaving discards them.</p>
        {drop && <div className="page-actions">
          {drop.price !== null && <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void submit(drop.price!)}>
            Lower to ${drop.price.toFixed(2)}
          </button>}
          <span>{drop.reason}</span>
        </div>}
        {preview && <ul style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>
          {preview.changes.map(({ field, from, to }, i) => (
            <li key={i}><strong>{field}</strong> · {from || "Empty"} → {to || "Remove"}</li>
          ))}
        </ul>}
        {error && <p className="post-result err" role="alert">{error}</p>}
        {updated && <p role="status">Updated on eBay.</p>}
        <div className="page-actions">
          <button type="button" className="btn btn-primary" disabled={!draft || busy} onClick={() => void submit(preview?.lowerTo)}>
            {busy ? (preview ? "Updating…" : "Checking eBay…") : preview ? "Confirm update" : "Update on eBay"}
          </button>
          {draft && <button type="button" className="btn btn-ghost" disabled={busy}
            onClick={() => { setDraft(undefined); setPreview(undefined); setError(""); }}>
            {preview?.lowerTo !== undefined ? "Cancel" : "Discard edits"}
          </button>}
        </div>
      </section>
      <fieldset className="listing-editor" disabled={busy || preview?.lowerTo !== undefined}>
        <Fields {...props} item={item} actions={actions} liveDraft={Boolean(draft)} />
      </fieldset>
    </>
  );
}

function Fields({ item, actions, soldComps, ebayMarketplaceId, liveDraft }: ListingEditorProps & { liveDraft?: boolean }) {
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
  const locked = item.stage === "posting";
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

      {item.stage !== "posted" && <div className="rewrite-row">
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
      </div>}
    </section>
    <PricePanel liveDraft={liveDraft} item={item} actions={actions} soldComps={soldComps} ebayMarketplaceId={ebayMarketplaceId} />
    <ItemDetails item={item} actions={actions} />
    </fieldset>
    <PoliciesPanel item={item} actions={actions} locked={locked} />
    </>
  );
}
