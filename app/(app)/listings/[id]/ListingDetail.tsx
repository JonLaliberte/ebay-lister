"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef } from "react";
import { CrossListPanel } from "@/app/CrossListPanel";
import { UploadProgress } from "@/app/UploadPanel";
import { formatTokens, formatUsd } from "@/lib/format";
import { clientIssues, listingEditable } from "@/lib/item-filters";
import { isEditable } from "@/lib/item-stage";
import { unknownsToCheck } from "@/lib/listing-claims";
import { lockLabel } from "@/lib/listing-locks";
import { canDelete, marketplaceChips, statusDetail } from "@/lib/listing-status";
import { uploadRunner, useUploadRunner } from "@/lib/upload-runner";
import type { ItemView } from "@/lib/types";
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
    <section className="card" aria-labelledby="item-fields-heading">
      <h2 id="item-fields-heading" className="card-title">Item</h2>
      <div className="field-grid">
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
    <section className="card" aria-labelledby="ai-instructions-heading">
      <h2 id="ai-instructions-heading" className="card-title">AI instructions</h2>
      <label className="ai-instructions">
        Extra instructions for this listing, sent along with the normal prompt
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
          <button type="button" className="btn btn-ghost" onClick={rewrite}>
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
    <section className="card review-flags" aria-labelledby="review-flags-heading">
      <h2 id="review-flags-heading" className="card-title">Flagged for you</h2>
      <p className="footnote">
        The AI saw these in the photos and kept them out of the listing. Add a
        note to the AI instructions and rewrite, or edit the listing yourself,
        then dismiss to post.
      </p>
      <ul>
        {flags.map((f) => (
          <li key={f}>{f}</li>
        ))}
      </ul>
      <button type="button" className="btn btn-ghost" onClick={() => l.actions.onEdit(item.id, { review_flags: [] })}>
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
    <section className="card unknowns" aria-labelledby="unknowns-heading">
      <h2 id="unknowns-heading" className="card-title">Unknowns to check</h2>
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
        <summary>Where each claim came from</summary>
        <ul>
          {claims.map((c) => (
            <li key={`${c.source}:${c.text}`}>
              <strong>{SOURCE_LABELS[c.source]}</strong>: {c.text}
              {c.source === "unknown" ? "" : ` (${c.confidence}% sure)`}
            </li>
          ))}
        </ul>
      </details>
      <p className="footnote">Kept out of the eBay listing. Fix anything wrong in the listing or the AI instructions.</p>
    </section>
  );
}

function PhotosPanel({ item }: { item: ItemView }) {
  const l = useLister();
  const inputRef = useRef<HTMLInputElement>(null);
  const upload = useUploadRunner();
  const editable = isEditable(item.stage);
  const last = item.photoIds.length - 1;
  const ours = upload.itemId === item.id;
  // This item's uploads on the server, apart from the one this tab is still
  // sending (UploadProgress shows that one).
  const serverUploads = l.uploads.filter(
    (u) => u.itemId === item.id && u.id !== upload.uploadId,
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
  const choose = () => {
    if (
      item.listing &&
      !window.confirm(
        `Adding photos sends ${item.sku} back to review and clears its written listing (locked 🔒 fields are kept). It is written again after you confirm. Add photos?`,
      )
    )
      return;
    inputRef.current?.click();
  };
  return (
    <section className="card" aria-labelledby="photos-heading">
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
    <section className="card" aria-labelledby="marketplaces-heading">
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
    <p className="footnote">
      AI cost for the latest write of this listing (including rewrites): {formatTokens(tokens)} tokens (≈{formatUsd(usd)}).
    </p>
  );
}

// soldComps: whether sold-price checks are set up on the server.
export function ListingDetail({ id, soldComps }: { id: string; soldComps: boolean }) {
  const l = useLister();
  const router = useRouter();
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
                  : "All changes saved"}
            </span>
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
      {detail && !notice && <p className="note">{detail}</p>}

      <div className="detail-grid">
        <div className="detail-main">
          <ItemFields item={item} />
          <ReviewFlags item={item} />
          <Unknowns item={item} />
          <AiInstructions item={item} />
          {item.stage === "writing" && (
            <p className="loading-card">
              <span className="spinner" aria-hidden="true" /> Writing this listing on the server…
            </p>
          )}
          {item.status === "done" && item.listing && (
            <ListingEditor
              item={item}
              photoById={l.photoById}
              actions={l.actions}
              soldComps={soldComps}
            />
          )}
        </div>
        <div className="detail-side">
          <PhotosPanel item={item} />
          <MarketplacesPanel item={item} />
          <AiCost item={item} />
        </div>
      </div>
    </div>
  );
}
