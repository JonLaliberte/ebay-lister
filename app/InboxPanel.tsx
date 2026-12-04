"use client";

import type { ItemView, PhotoView } from "@/lib/types";

interface InboxPanelProps {
  photos: PhotoView[];
  targets: ItemView[];
  onMove: (photoId: string, itemId: string) => void;
  onNewItem: (photo: PhotoView) => void;
  onRemove: (photoId: string) => void;
}

// Photos in no item: the sorter could not place them, their item was
// deleted, or they were moved out by hand.
export function InboxPanel({
  photos,
  targets,
  onMove,
  onNewItem,
  onRemove,
}: InboxPanelProps) {
  if (!photos.length) return null;
  return (
    <section className="panel" aria-labelledby="inbox-heading">
      <div className="result-head">
        <h3 id="inbox-heading">Inbox</h3>
        <span className="badge">
          {photos.length} photo{photos.length === 1 ? "" : "s"} not in an item
        </span>
      </div>
      <p style={{ marginTop: 0, color: "var(--color-ink-soft)" }}>
        Move each photo into an item, start a new item with it, or remove it.
        Adding a photo to a written listing sends that item back to grouping
        review.
      </p>
      <div className="board-thumbs">
        {photos.map((p) => (
          <figure className="board-thumb" key={p.id}>
            <div className="board-thumb-img">
              {p.processed ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={p.previewUrl} alt="Inbox photo" />
              ) : (
                <span className="thumb-pending">
                  {p.error ? `Can't read this photo: ${p.error}` : "Processing…"}
                </span>
              )}
            </div>
            <select
              className="move-select"
              value=""
              aria-label="Move photo to an item"
              onChange={(e) => {
                const value = e.target.value;
                if (value === "new") onNewItem(p);
                else if (value) onMove(p.id, value);
              }}
            >
              <option value="">Move to…</option>
              <option value="new">＋ New item</option>
              {targets.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.sku} · {t.listing?.title || t.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn-ghost danger"
              aria-label="Remove photo"
              onClick={() => onRemove(p.id)}
            >
              Remove
            </button>
          </figure>
        ))}
      </div>
    </section>
  );
}
