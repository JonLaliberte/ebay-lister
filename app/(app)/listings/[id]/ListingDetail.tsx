"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useSyncExternalStore } from "react";
import { CrossListPanel } from "@/app/CrossListPanel";
import { CapturePanel } from "@/app/CapturePanel";
import { UploadProgress } from "@/app/UploadPanel";
import { useCaptureSession } from "@/lib/capture-session";
import { formatTokens, formatUsd } from "@/lib/format";
import { clientIssues, listingEditable } from "@/lib/item-filters";
import { isBusy, isEditable } from "@/lib/item-stage";
import { unknownsToCheck } from "@/lib/listing-claims";
import { lockLabel } from "@/lib/listing-locks";
import { canDelete, marketplaceChips, statusDetail } from "@/lib/listing-status";
import { uploadRunner, useUploadRunner } from "@/lib/upload-runner";
import type { ItemView } from "@/lib/types";
import { shippingSchema } from "@/lib/validation";
import { useLister } from "../../lister-context";
import { StatusPill } from "../badges";
import { ListingEditor } from "./ListingEditor";

function StageAction({ item, issues }: { item: ItemView; issues: string[] }) {
  const l = useLister();
  switch (item.stage) {
    case "grouped":
      return (
        <button type="button" className="btn btn-primary" disabled={!item.photoIds.length} onClick={() => void l.confirm(item.id)}>
          Confirm photos &amp; write listing
        </button>
      );
    case "write_error":
      return (
        <button type="button" className="btn btn-primary" onClick={() => l.retry(item.id)}>
          Retry writing
        </button>
      );
    case "ready":
    case "post_error":
      return (
        <button
          type="button"
          className="btn btn-primary"
          disabled={!l.ebayConnected || issues.length > 0}
          title={!l.ebayConnected ? "Connect eBay in Settings first" : issues[0]}
          onClick={() => void l.post(item.id)}
        >
          {item.stage === "post_error" ? "Try posting again" : "Post to eBay"}
        </button>
      );
    case "posted":
      return item.listingId ? (
        <a className="btn btn-ghost" href={`https://www.ebay.com/itm/${item.listingId}`} target="_blank" rel="noopener noreferrer">
          View on eBay ↗
        </a>
      ) : null;
    default:
      return null;
  }
}

function ItemFields({ item }: { item: ItemView }) {
  const l = useLister();
  return (
    <section className="card side-fields o-item" aria-labelledby="item-fields-heading">
      <h2 id="item-fields-heading" className="card-title">Item</h2>
      <div className="field-grid compact">
        <label>
          Name
          <input
            type="text"
            aria-label="Item name"
            value={item.name}
            maxLength={255}
            disabled={!isEditable(item.stage)}
            onChange={(e) => l.rename(item.id, e.target.value)}
            onBlur={() => l.blurSave(item.id)}
          />
        </label>
        <label>
          SKU
          <input type="text" value={item.sku} readOnly />
        </label>
        <label>
          Location note
          <input
            type="text"
            aria-label="Location note"
            value={item.locationNote}
            maxLength={255}
            placeholder="Shelf, bin, box… (not sent to eBay)"
            disabled={!(isEditable(item.stage) || item.stage === "posted")}
            onChange={(e) => l.editLocationNote(item.id, e.target.value)}
            onBlur={() => l.blurSave(item.id)}
          />
        </label>
      </div>
    </section>
  );
}

function AiInstructions({ item }: { item: ItemView }) {
  const l = useLister();
  if (item.stage === "posted") return null;
  const locked = item.lockedFields ?? [];
  const canRewrite = item.stage === "ready" || item.stage === "post_error";
  const rewrite = () => {
    if (!window.confirm(`Write ${item.sku}'s listing again from its photos? Fields you haven't locked (🔒) are replaced.`)) return;
    void l.rewrite(item.id);
  };
  return (
    <section className="card side-fields o-ai" aria-labelledby="ai-instructions-heading">
      <h2 id="ai-instructions-heading" className="card-title">AI instructions</h2>
      <label className="ai-instructions">
        <span className="help">Extra instructions for this listing, sent with the normal prompt.</span>
        <textarea
          aria-label="AI instructions"
          rows={3}
          maxLength={2000}
          value={item.aiInstructions ?? ""}
          placeholder="e.g. Tested and works. Include that the charger is not included."
          disabled={!isEditable(item.stage)}
          onChange={(e) => l.actions.onGroupEdit(item.id, { aiInstructions: e.target.value })}
          onBlur={() => l.blurSave(item.id)}
        />
      </label>
      {canRewrite && (
        <div className="ai-instructions-actions">
          <button type="button" className="btn btn-ghost btn-sm" onClick={rewrite}>
            Rewrite listing
          </button>
        </div>
      )}
      <p className="footnote">
        Used the next time the listing is written
        {item.stage === "grouped" ? " (when you confirm)" : " (Rewrite listing)"}.{" "}
        {locked.length
          ? `Locked fields keep their values and are sent to the AI as facts: ${locked.map(lockLabel).join(", ")}.`
          : "Lock a field with 🔓 to keep its value through a rewrite; the AI gets it as a fact."}
      </p>
    </section>
  );
}

// Defects the writer saw but kept out of the listing; the seller decides
// whether to mention them, then dismisses the flags to post.
function ReviewFlags({ item }: { item: ItemView }) {
  const l = useLister();
  const flags = item.listing?.review_flags ?? [];
  if (!flags.length || !listingEditable(item)) return null;
  return (
    <section className="banner-card warn o-flags" id={`flags-${item.id}`} aria-labelledby="review-flags-heading">
      <div className="banner-body">
        <h2 id="review-flags-heading" className="banner-tag">Flagged for you · blocks posting</h2>
        <ul>
          {flags.map((f) => (
            <li key={f}>{f}</li>
          ))}
        </ul>
        <p className="help">
          The AI saw {flags.length === 1 ? "this" : "these"} in the photos and kept {flags.length === 1 ? "it" : "them"} out
          of the listing. Mention {flags.length === 1 ? "it" : "them"} in the listing or the AI instructions, then dismiss.
        </p>
      </div>
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => l.actions.onEdit(item.id, { review_flags: [] })}>
        Dismiss
      </button>
    </section>
  );
}

const SOURCE_LABELS = {
  photo: "Photo",
  seller_notes: "Your notes",
  researched: "Researched",
  unknown: "Best guess",
} as const;

// The writer's best guesses (claims with no direct evidence), for the seller
// to check. Never posted, and they don't block posting.
function Unknowns({ item }: { item: ItemView }) {
  const claims = item.listing?.claims ?? [];
  const unknowns = unknownsToCheck(item.listing);
  if (!claims.length || item.stage === "posted") return null;
  return (
    <section className="banner-card o-flags" aria-labelledby="unknowns-heading">
      <div className="banner-body">
      <h2 id="unknowns-heading" className="banner-tag">Unknowns to check</h2>
      {unknowns.length ? (
        <ul>
          {unknowns.map((u) => (
            <li key={u}>{u}</li>
          ))}
        </ul>
      ) : (
        <p className="muted">Every claim in this listing came from the photos, your notes or research.</p>
      )}
      <details>
        <summary>Where each claim came from ({claims.length})</summary>
        <ul>
          {claims.map((c) => (
            <li key={`${c.source}:${c.text}`}>
              <strong>{SOURCE_LABELS[c.source]}</strong>: {c.text}
              {c.source === "unknown" ? "" : ` (${c.confidence}% sure)`}
            </li>
          ))}
        </ul>
        <p className="help">Kept out of the eBay listing. Fix anything wrong in the listing or the AI instructions.</p>
      </details>
      </div>
    </section>
  );
}

// What blocks posting, next to the Post button, and what is already done.
function ReviewChecklist({ item }: { item: ItemView }) {
  const { actions, reviewsEnabled } = useLister();
  if (!reviewsEnabled) return null;
  const review = item.listingReview;
  const busy = review?.status === "waiting" || review?.status === "pending";
  const problems = review?.problems ?? [];
  return (
    <div className="listing-review" aria-live="polite">
      <strong>Listing review</strong>
      {busy ? (
        <p>{review.status === "waiting" ? "Waiting for the price check…" : "Reviewing…"}</p>
      ) : review && review.status !== "done" && (
        <p>{review.status === "timeout" ? "Review timed out." : "Review failed."} You can still post.</p>
      )}
      {(review?.status === "done" || problems.length > 0) && review && (
        <>
          {review.stale && <p>Reviewed before your last edit</p>}
          {!problems.length && !review.stale && <p>Approved</p>}
          {problems.map((p, index) => (
            <p key={index}>
              <strong>{p.level === "must fix" ? "Must fix" : "Worth checking"} · {p.field}</strong>
              <br />{p.problem}<br />Suggested fix: {p.fix}
            </p>
          ))}
          {problems.some((p) => p.level === "must fix") && (
            <p className="help">Post all ready skips this listing. You can still post it individually.</p>
          )}
        </>
      )}
      {review?.status !== "pending" && (!review || review.stale || review.status !== "done") && (
        <button type="button" className="btn btn-ghost" onClick={() => void actions.onReview(item.id)}>
          {!review || review.status === "waiting" ? "Review listing" : "Review again"}
        </button>
      )}
    </div>
  );
}

function ReadyToPost({ item, issues }: { item: ItemView; issues: string[] }) {
  const listing = item.listing;
  if (!listing || !listingEditable(item)) return null;
  const price = Number(listing.suggested_price);
  const priceOk = Number.isFinite(price) && price > 0;
  const prep = item.preparation;
  const done = [
    { ok: Boolean(listing.title.trim()) && listing.title.length <= 80, text: `Title ${listing.title.length}/80` },
    { ok: priceOk, text: priceOk ? `Price $${price.toFixed(2)}` : "Price" },
    {
      ok: Boolean(prep) && prep!.categoryId === listing.category_id && prep!.conditions.some((c) => c.value === listing.ebay_condition),
      text: "Category and condition",
    },
    { ok: shippingSchema.safeParse(item.shipping).success, text: "Policies and ship-from" },
  ].filter((c) => c.ok);
  const flagged = Boolean(listing.review_flags?.length);
  return (
    <section className="card ready-card o-ready" aria-labelledby="ready-heading">
      <h2 id="ready-heading" className="card-title">Ready to post?</h2>
      <ul aria-label="Review issues">
        {issues.map((i) => (
          <li key={i} className="no">
            <span>
              {i}
              {flagged && /flagged/i.test(i) && (
                <>
                  {" "}
                  <a href={`#flags-${item.id}`}>Go to it</a>
                </>
              )}
            </span>
          </li>
        ))}
        {done.map((c) => (
          <li key={c.text} className="ok">{c.text}</li>
        ))}
      </ul>
      {!issues.length && <p className="help">Everything eBay needs is filled in.</p>}
      <ReviewChecklist item={item} />
    </section>
  );
}

// Which photos the AI reads when it writes; every photo publishes.
function PhotoAnalysis({ item }: { item: ItemView }) {
  const l = useLister();
  const photos = item.photoIds.map((id) => l.photoById(id));
  const reading = photos.filter((p) => p?.analysisSelected).length;
  // The photo API refuses changes while the writer or a post owns the item.
  const locked = item.stage === "posted" || isBusy(item.stage);
  return (
    <details className="photo-analysis">
      <summary>Photos the AI reads ({reading} of {item.photoIds.length}) · save originals</summary>
      <p className="help">
        All item photos publish. Choose which photos the AI reads when it writes the listing; include
        labels and defects. Originals are kept on the server.
      </p>
      <ul>
        {item.photoIds.map((id, i) => {
          const p = photos[i];
          return p ? (
            <li key={id}>
              <label>
                <input
                  type="checkbox"
                  checked={p.analysisSelected}
                  disabled={locked}
                  onChange={(e) => l.actions.onToggleAnalysis(id, e.target.checked)}
                />
                Use photo {i + 1} for analysis
              </label>
              <a href={`/api/photos/${id}/original`} download={`${item.sku}-${i + 1}-original`}>
                Save original
              </a>
            </li>
          ) : null;
        })}
      </ul>
    </details>
  );
}

function PhotosPanel({ item }: { item: ItemView }) {
  const l = useLister();
  const inputRef = useRef<HTMLInputElement>(null);
  const upload = useUploadRunner();
  const capture = useCaptureSession();
  const editable = isEditable(item.stage);
  const last = item.photoIds.length - 1;
  const ours = upload.itemId === item.id;
  // This item's uploads on the server, apart from the ones this tab is still
  // sending (UploadProgress and CapturePanel show those).
  const serverUploads = l.uploads.filter(
    (u) => u.itemId === item.id && u.id !== upload.uploadId && u.id !== capture.uploadId,
  );
  const adding = serverUploads
    .filter((u) => u.state === "sorting")
    .reduce((n, u) => n + u.photoCount, 0);
  // Never finished: a closed tab, a discarded upload, or another device
  // still sending. Housekeeping adds what arrived after 24 hours.
  const unfinished = serverUploads.filter((u) => u.state === "uploading");
  const failed = serverUploads.filter((u) => u.state === "failed");
  const start = async (files: File[]) => {
    if (!files.length) return;
    // Adding photos bumps the item's revision; an edit still waiting to be
    // saved would then be refused as a conflict and lost, so save it first.
    if (!(await l.flush(item.id))) {
      l.report(new Error("A change was not saved (see the note above), so the photos were not uploaded."));
      return;
    }
    await uploadRunner().start(files, item.id);
  };
  const confirmAdding = () =>
    !item.listing ||
    window.confirm(
      `Adding photos sends ${item.sku} back to review and clears its written listing (locked 🔒 fields are kept). It is written again after you confirm. Add photos?`,
    );
  const choose = () => {
    if (confirmAdding()) inputRef.current?.click();
  };
  return (
    <section className="card o-photos" aria-labelledby="photos-heading">
      <div className="card-head">
        <div className="card-head-title">
          <h2 id="photos-heading" className="card-title">Photos</h2>
          <span className="nav-count">{item.photoIds.length}</span>
        </div>
        {editable && (
          <button
            type="button"
            className="btn btn-ghost"
            disabled={upload.phase !== "idle"}
            title={upload.phase !== "idle" ? "Wait for the current upload to finish" : undefined}
            onClick={choose}
          >
            Add photos
          </button>
        )}
        <input
          ref={inputRef}
          type="file"
          accept="image/*,.heic,.heif"
          multiple
          hidden
          onChange={(e) => {
            void start(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />
      </div>
      <CapturePanel
        itemId={item.id}
        disabled={!editable}
        confirmStart={confirmAdding}
      />
      {ours && <UploadProgress upload={upload} forItem />}
      {adding > 0 && (
        <p className="note" role="status">
          <span className="spinner small" aria-hidden="true" /> Adding {adding} photo
          {adding === 1 ? "" : "s"}…
        </p>
      )}
      {unfinished.map((u) => (
        <p className="note" key={u.id}>
          An upload of {u.photoCount} photo{u.photoCount === 1 ? "" : "s"} for this listing
          didn&rsquo;t finish. Photos may still be arriving from another device; after 24
          hours without new ones, the ones that arrived are added.{" "}
          <button
            type="button"
            className="btn-ghost"
            disabled={u.photoCount === 0}
            onClick={() => l.finishUpload(u.id)}
          >
            Add the {u.photoCount} that arrived
          </button>
        </p>
      ))}
      {failed.map((u) => (
        <p className="note note-error" key={u.id} role="alert">
          Adding {u.photoCount} photo{u.photoCount === 1 ? "" : "s"} failed:{" "}
          {u.error ?? "unknown error"} Photos that weren&rsquo;t added are in the inbox on{" "}
          <Link href="/listings/new">New listing</Link>.
        </p>
      ))}
      {item.photoIds.length === 0 ? (
        <p className="muted">
          No photos. Add some, or move photos in from the inbox on{" "}
          <Link href="/listings/new">New listing</Link>.
        </p>
      ) : (
        <ol className="photo-grid">
          {item.photoIds.map((id, i) => {
            const p = l.photoById(id);
            return (
              <li key={id} className={i === 0 ? "photo-cover" : undefined}>
                {p?.processed ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={p.previewUrl} alt={`Photo ${i + 1}${i === 0 ? " (cover)" : ""}`} />
                ) : (
                  <span className="thumb-empty">{p?.error ?? "Processing…"}</span>
                )}
                {editable && (
                  <div className="photo-actions">
                    <button type="button" className="btn-ghost" aria-label={`Move photo ${i + 1} earlier`} disabled={i === 0} onClick={() => void l.reorderPhoto(item.id, i, i - 1)}>
                      ◀
                    </button>
                    <button type="button" className="btn-ghost" aria-label={`Move photo ${i + 1} later`} disabled={i === last} onClick={() => void l.reorderPhoto(item.id, i, i + 1)}>
                      ▶
                    </button>
                    <button type="button" className="btn-ghost" aria-label={`Move photo ${i + 1} to the inbox`} onClick={() => void l.movePhoto(id, "orphans")}>
                      To inbox
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {item.photoIds.length > 0 && <PhotoAnalysis item={item} />}
      {editable && item.listing && (
        <p className="footnote">
          Changing photos sends a written listing back to review; it is written
          again after you confirm.
        </p>
      )}
    </section>
  );
}

function MarketplacesPanel({ item }: { item: ItemView }) {
  const l = useLister();
  return (
    <section className="card o-market" aria-labelledby="marketplaces-heading">
      <h2 id="marketplaces-heading" className="card-title">Marketplaces</h2>
      <ul className="marketplace-rows">
        {marketplaceChips(item).map((c) => (
          <li key={c.id}>
            <span className={`mk-chip mk-${c.state}`}>{c.label} · {c.text}</span>
            {c.href && (
              <a href={c.href} target="_blank" rel="noopener noreferrer">
                {c.id === "ebay" ? "View on eBay ↗" : "Open ↗"}
              </a>
            )}
          </li>
        ))}
      </ul>
      {item.stage === "post_error" && item.postError && (
        <p className="post-result err">⚠️ {item.postError}</p>
      )}
      {(item.postWarnings ?? []).map((w) => (
        <p className="post-result warn" key={w}>⚠️ {w}</p>
      ))}
      {!l.ebayConnected && item.stage !== "posted" && (
        <p className="post-hint">
          eBay isn&rsquo;t connected. <Link href="/settings">Connect it in Settings</Link>;
          waiting posts continue once it is.
        </p>
      )}
      {item.listing && <CrossListPanel group={item} onGroupEdit={l.actions.onGroupEdit} />}
    </section>
  );
}

function AiCost({ item }: { item: ItemView }) {
  const usage = item.usage ?? [];
  if (!usage.length) return null;
  const tokens = usage.reduce((n, u) => n + u.input + u.output + u.cacheRead + u.cacheWrite, 0);
  const usd = usage.reduce((n, u) => n + (u.estimatedUsd ?? 0), 0);
  return (
    <p className="footnote o-cost">
      AI cost for this item (including rewrites and reviews): {formatTokens(tokens)} tokens (≈{formatUsd(usd)}).
    </p>
  );
}

// soldComps: whether sold-price checks are set up on the server.
// Matches the one-column layout in globals.css (.detail-grid, 1000px).
const NARROW = "(max-width: 1000px)";
function useNarrow(): boolean {
  return useSyncExternalStore(
    (change) => {
      const mq = window.matchMedia(NARROW);
      mq.addEventListener("change", change);
      return () => mq.removeEventListener("change", change);
    },
    () => window.matchMedia(NARROW).matches,
    () => false,
  );
}

export function ListingDetail({ id, soldComps, ebayMarketplaceId }: { id: string; soldComps: boolean; ebayMarketplaceId: string }) {
  const l = useLister();
  const router = useRouter();
  const narrow = useNarrow();
  const item = l.itemById.get(id);

  if (!item)
    return (
      <div className="page">
        <p className="breadcrumb"><Link href="/listings">Listings</Link></p>
        <div className="empty-state">
          <h1>Listing not found</h1>
          <p>It may have been deleted, here or on another device.</p>
          <Link className="btn btn-primary" href="/listings">Back to listings</Link>
        </div>
      </div>
    );

  const issues = clientIssues(item);
  // On narrow screens these lead the page, ahead of the editor. They move
  // in the DOM rather than by CSS order, so Tab follows what you see.
  const ready = (
    <>
      <ReadyToPost item={item} issues={issues} />
      <PhotosPanel item={item} />
    </>
  );
  const notice = l.notices[item.id];
  const detail = statusDetail(item, issues);
  const remove = async () => {
    if (!window.confirm(`Delete ${item.sku}? Its photos go back to the inbox.`)) return;
    if (await l.deleteItem(item.id)) router.push("/listings");
  };

  return (
    <div className="page" data-sku={item.sku} data-stage={item.stage}>
      <p className="breadcrumb">
        <Link href="/listings">Listings</Link> / {item.sku}
      </p>
      <header className="page-head">
        <div>
          <h1>{item.listing?.title || item.name}</h1>
          <div className="head-meta">
            <StatusPill item={item} />
            <span className="save-state" role="status">
              {l.saving
                ? "Saving…"
                : l.saveFailed.has(item.id)
                  ? "Last change not saved"
                  : item.stage === "posted" ? "Live on eBay" : "All changes saved"}
            </span>
            {item.listing?.importedOffer && (
              <span className="muted">
                At import · {item.listing.importedOffer.marketplaceId}
                {item.listing.importedOffer.quantity !== undefined && ` · Qty ${item.listing.importedOffer.quantity}`}
                {item.listing.importedOffer.bestOfferEnabled !== undefined &&
                  ` · Best Offer ${item.listing.importedOffer.bestOfferEnabled ? "on" : "off"}`}
              </span>
            )}
            {l.saving && (
              <button type="button" className="btn-ghost" onClick={() => void l.flush(item.id)}>
                Save now
              </button>
            )}
          </div>
        </div>
        <div className="page-actions">
          {canDelete(item) && (
            <button type="button" className="btn btn-ghost danger" onClick={() => void remove()}>
              Delete
            </button>
          )}
          <StageAction item={item} issues={issues} />
        </div>
      </header>

      {notice && <p className="post-result err" role="alert">⚠️ {notice}</p>}
      {/* A written listing's first issue is in Ready to post. */}
      {detail && !notice && !(item.listing && detail === issues[0]) && <p className="note">{detail}</p>}

      <div className="detail-grid">
        <div className="detail-main">
          {narrow && ready}
          <ReviewFlags item={item} />
          <Unknowns item={item} />
          {item.stage === "writing" && (
            <p className="loading-card o-listing">
              <span className="spinner" aria-hidden="true" /> Writing this listing on the server…
            </p>
          )}
          {item.status === "done" && item.listing && (
            <ListingEditor key={item.id} item={item} actions={l.actions} soldComps={soldComps} ebayMarketplaceId={ebayMarketplaceId} />
          )}
        </div>
        <div className="detail-side">
          {!narrow && ready}
          <MarketplacesPanel item={item} />
          <ItemFields item={item} />
          <AiInstructions item={item} />
          <AiCost item={item} />
        </div>
      </div>
    </div>
  );
}
