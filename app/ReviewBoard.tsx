"use client";

import { useState } from "react";
import type { ItemView, PhotoView, UploadView } from "@/lib/types";

// "orphans" is the upload's inbox: photos in no item.
type Target = string;

interface ReviewBoardProps {
  upload: UploadView;
  groups: ItemView[];
  orphanIds: string[];
  photoById: (id: string) => PhotoView | undefined;
  notices: Record<string, string>;
  onRename: (groupId: string, name: string) => void;
  onLocationNote: (groupId: string, note: string) => void;
  onBlurSave: (groupId: string) => void;
  onMovePhoto: (photoId: string, toGroupId: Target) => void;
  onReorderPhoto: (groupId: string, fromIndex: number, toIndex: number) => void;
  onDeleteGroup: (groupId: string) => void;
  onAddGroup: () => void;
  onConfirm: (groupId: string) => void;
  onConfirmAll: () => void;
}

function MoveSelect({
  photoId,
  currentGroupId,
  groups,
  onMovePhoto,
}: {
  photoId: string;
  currentGroupId: Target;
  groups: ItemView[];
  onMovePhoto: ReviewBoardProps["onMovePhoto"];
}) {
  return (
    <select
      className="move-select"
      value={currentGroupId}
      aria-label="Move photo to a different item"
      onChange={(e) => onMovePhoto(photoId, e.target.value)}
      onClick={(e) => e.stopPropagation()}
    >
      {groups.map((g) => (
        <option key={g.id} value={g.id}>
          {g.sku} · {g.name}
        </option>
      ))}
      <option value="orphans">Needs review (inbox)</option>
    </select>
  );
}

interface DragState {
  draggable?: boolean;
  isCover?: boolean;
  dragging?: boolean;
  dropTarget?: boolean;
  onDragStart?: (e: React.DragEvent) => void;
  onDragEnter?: () => void;
  onDragEnd?: () => void;
  onDrop?: () => void;
}

function Thumb({
  photoId,
  groupId,
  groups,
  photoById,
  onMovePhoto,
  drag,
}: {
  photoId: string;
  groupId: Target;
  groups: ItemView[];
  photoById: ReviewBoardProps["photoById"];
  onMovePhoto: ReviewBoardProps["onMovePhoto"];
  drag?: DragState;
}) {
  const photo = photoById(photoId);
  if (!photo) return null;
  const cls = ["board-thumb"];
  if (drag?.draggable) cls.push("draggable");
  if (drag?.dragging) cls.push("dragging");
  if (drag?.dropTarget) cls.push("drop-target");
  return (
    <figure
      className={cls.join(" ")}
      draggable={drag?.draggable || undefined}
      onDragStart={drag?.onDragStart}
      onDragEnter={drag?.onDragEnter}
      onDragOver={drag?.draggable ? (e) => e.preventDefault() : undefined}
      onDrop={drag?.onDrop}
      onDragEnd={drag?.onDragEnd}
    >
      <div className="board-thumb-img">
        {photo.processed ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={photo.previewUrl} alt="Item photo" />
        ) : (
          <span className="thumb-pending">
            {photo.error ? `Can't read this photo: ${photo.error}` : "Processing…"}
          </span>
        )}
        {drag?.isCover && <span className="thumb-cover-badge">Cover</span>}
      </div>
      <MoveSelect
        photoId={photoId}
        currentGroupId={groupId}
        groups={groups}
        onMovePhoto={onMovePhoto}
      />
    </figure>
  );
}

// An item's ordered photo strip with drag-to-reorder. Order is the eBay photo
// order (first = cover); the server stores it as each photo's position.
function PhotoGrid({
  group,
  groups,
  photoById,
  onMovePhoto,
  onReorderPhoto,
}: {
  group: ItemView;
  groups: ItemView[];
  photoById: ReviewBoardProps["photoById"];
  onMovePhoto: ReviewBoardProps["onMovePhoto"];
  onReorderPhoto: ReviewBoardProps["onReorderPhoto"];
}) {
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [overIndex, setOverIndex] = useState<number | null>(null);

  const reset = () => {
    setDragIndex(null);
    setOverIndex(null);
  };

  return (
    <div className="board-thumbs">
      {group.photoIds.map((pid, i) => (
        <Thumb
          key={pid}
          photoId={pid}
          groupId={group.id}
          groups={groups}
          photoById={photoById}
          onMovePhoto={onMovePhoto}
          drag={{
            draggable: group.photoIds.length > 1,
            isCover: i === 0,
            dragging: dragIndex === i,
            dropTarget: overIndex === i && dragIndex !== null && dragIndex !== i,
            onDragStart: (e) => {
              setDragIndex(i);
              e.dataTransfer.effectAllowed = "move";
              // Firefox won't start a drag unless some data is set.
              e.dataTransfer.setData("text/plain", pid);
            },
            onDragEnter: () => setOverIndex(i),
            onDragEnd: reset,
            onDrop: () => {
              if (dragIndex !== null && dragIndex !== i) {
                onReorderPhoto(group.id, dragIndex, i);
              }
              reset();
            },
          }}
        />
      ))}
    </div>
  );
}

export function ReviewBoard({
  upload,
  groups,
  orphanIds,
  photoById,
  notices,
  onRename,
  onLocationNote,
  onBlurSave,
  onMovePhoto,
  onReorderPhoto,
  onDeleteGroup,
  onAddGroup,
  onConfirm,
  onConfirmAll,
}: ReviewBoardProps) {
  const totalPhotos =
    groups.reduce((n, g) => n + g.photoIds.length, 0) + orphanIds.length;
  const usableGroups = groups.filter((g) => g.photoIds.length > 0);
  const headingId = `review-heading-${upload.id}`;

  return (
    <section className="panel" aria-labelledby={headingId}>
      <div className="result-head">
        <h3 id={headingId}>
          {groups.length} item{groups.length === 1 ? "" : "s"} to check · upload
          of {new Date(upload.createdAt).toLocaleString()}
        </h3>
        <span className="badge">{totalPhotos} photos</span>
      </div>
      <p style={{ marginTop: 0, color: "var(--color-ink-soft)" }}>
        Check the groupings below. Rename an item, note where it is stored, drag
        photos to reorder them (the first photo is the eBay cover), or use the
        menu under any photo to move it. Nothing is written until you confirm —
        then the server writes each listing, even after you close this tab.
      </p>

      <div className="board">
        {groups.map((group) => (
          <article
            className="board-item"
            key={group.id}
            data-sku={group.sku}
            data-stage={group.stage}
          >
            <header className="board-item-head">
              <span className="sku-tag" title="SKU, assigned automatically">
                {group.sku}
              </span>
              <input
                type="text"
                className="board-name"
                value={group.name}
                aria-label="Item name"
                maxLength={255}
                onChange={(e) => onRename(group.id, e.target.value)}
                onBlur={() => onBlurSave(group.id)}
              />
              <input
                type="text"
                className="board-location"
                value={group.locationNote}
                placeholder="Where it's stored (optional)"
                aria-label={`Location note for ${group.name}`}
                maxLength={255}
                onChange={(e) => onLocationNote(group.id, e.target.value)}
                onBlur={() => onBlurSave(group.id)}
              />
              <button
                type="button"
                className="btn-ghost"
                disabled={group.photoIds.length === 0}
                onClick={() => onConfirm(group.id)}
              >
                Confirm
              </button>
              <button
                type="button"
                className="btn-ghost danger"
                aria-label={`Delete ${group.name}`}
                onClick={() => onDeleteGroup(group.id)}
              >
                Delete
              </button>
            </header>
            {notices[group.id] && (
              <p className="note note-error" role="alert">
                {notices[group.id]}
              </p>
            )}
            {group.photoIds.length === 0 ? (
              <p className="board-empty">
                Empty — move photos here using the menu under a photo.
              </p>
            ) : (
              <PhotoGrid
                group={group}
                groups={groups}
                photoById={photoById}
                onMovePhoto={onMovePhoto}
                onReorderPhoto={onReorderPhoto}
              />
            )}
          </article>
        ))}
      </div>

      {orphanIds.length > 0 && (
        <article className="board-item needs-review">
          <header className="board-item-head">
            <strong>⚠️ Needs review ({orphanIds.length})</strong>
            <span style={{ fontSize: "0.82rem", color: "var(--color-ink-faint)" }}>
              These didn&rsquo;t clearly belong to one item — assign each below.
            </span>
          </header>
          <div className="board-thumbs">
            {orphanIds.map((pid) => (
              <Thumb
                key={pid}
                photoId={pid}
                groupId="orphans"
                groups={groups}
                photoById={photoById}
                onMovePhoto={onMovePhoto}
              />
            ))}
          </div>
        </article>
      )}

      <div className="result-actions">
        <button type="button" className="btn btn-ghost" onClick={onAddGroup}>
          ＋ New item
        </button>
        <button
          type="button"
          className="btn btn-primary"
          onClick={onConfirmAll}
          disabled={usableGroups.length === 0}
        >
          ✍️ Confirm all and write {usableGroups.length} listing
          {usableGroups.length === 1 ? "" : "s"}
        </button>
      </div>
    </section>
  );
}
