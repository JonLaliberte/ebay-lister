"use client";

import { useRef, useState, type DragEvent } from "react";
import {
  uploadRunner,
  useUploadRunner,
  type UploadRunnerState,
} from "@/lib/upload-runner";
import type { UploadView } from "@/lib/types";
import { CapturePanel } from "@/app/CapturePanel";

// The view of this tab's upload. The upload itself runs in lib/upload-runner,
// so it carries on (and its tab-close guard stays) while the owner is on
// another screen, and this panel picks it up again on return.
export function UploadPanel() {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const upload = useUploadRunner();
  const { phase, itemId } = upload;
  // An upload for one listing shows on that listing's page, not here.
  const ours = itemId === null;
  // Not called while rendering: the runner is created in the browser only.
  const start = (list: FileList | null) =>
    uploadRunner().start(Array.from(list ?? []));

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    void start(e.dataTransfer.files);
  };

  return (
    <section className="panel" aria-labelledby="upload-heading">
      <h2 id="upload-heading" className="section-label">
        Add photos
      </h2>
      <p className="field-hint">
        Add every photo for the batch at once, or take them one at a time on your
        phone and tap Done after the last one. The server sorts them into items
        and gives each item its own SKU (Personal-0001, Personal-0002, …). You
        can note where each item is stored when you review the groupings.
      </p>
      <CapturePanel />
      <div
        className={`dropzone${dragging ? " dragging" : ""}`}
        role="button"
        tabIndex={0}
        aria-disabled={phase !== "idle"}
        onClick={() => phase === "idle" && inputRef.current?.click()}
        onKeyDown={(e) => {
          if (phase === "idle" && (e.key === "Enter" || e.key === " "))
            inputRef.current?.click();
        }}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
      >
        <span className="icon" aria-hidden="true">
          📸
        </span>
        <strong>
          {phase === "idle"
            ? "Tap to choose photos, or drag them all here"
            : !ours
              ? "Finishing the photos being added to a listing…"
              : phase === "decide"
                ? "Retry, sort or discard the current upload below to add more"
                : upload.rows.length
                  ? "Finishing the current upload…"
                  : "Starting the upload…"}
        </strong>
        <span>JPG, PNG, WebP or HEIC · up to 60 MB each</span>
        <input
          ref={inputRef}
          type="file"
          accept="image/*,.heic,.heif"
          multiple
          hidden
          onChange={(e) => {
            void start(e.target.files);
            e.target.value = "";
          }}
        />
      </div>

      {ours && <UploadProgress upload={upload} />}
    </section>
  );
}

// Progress of this tab's upload, with the retry / finish / discard choice
// when some photos failed. `forItem` words it for photos added to a listing.
export function UploadProgress({
  upload,
  forItem = false,
}: {
  upload: UploadRunnerState<File>;
  forItem?: boolean;
}) {
  const { phase, uploadId, rows, error, notice } = upload;
  const done = rows.filter((r) => r.state === "done").length;
  const failed = rows.filter((r) => r.state === "failed");
  const totalBytes = rows.reduce((n, r) => n + r.file.size, 0);
  const sentBytes = rows.reduce(
    (n, r) => n + (r.state === "done" ? r.file.size : r.loaded),
    0,
  );
  return (
    <>
      {rows.length > 0 && (
        <div className="upload-progress" aria-live="polite">
          <p>
            {phase === "completing"
              ? "Finishing the upload…"
              : `Uploaded ${done} of ${rows.length} photos${failed.length ? ` · ${failed.length} failed` : ""}.`}{" "}
            {phase === "decide"
              ? `Retry the failed photos, ${forItem ? "add" : "sort"} the ones that arrived, or discard this upload here.`
              : "You can use the rest of the app meanwhile; keep this tab open until the upload finishes."}
          </p>
          <progress
            value={sentBytes}
            max={totalBytes || 1}
            aria-label="Upload progress"
          />
          <ul className="upload-list">
            {rows.map((r) => (
              <li key={r.photoId} className={`upload-row ${r.state}`}>
                <span className="upload-name">{r.file.name}</span>
                <progress
                  value={r.state === "done" ? r.file.size : r.loaded}
                  max={r.file.size || 1}
                  aria-label={`${r.file.name} progress`}
                />
                <span>
                  {r.state === "failed"
                    ? `Failed: ${r.error ?? "unknown error"}`
                    : r.state === "done"
                      ? "✓"
                      : r.state === "sending"
                        ? "Sending…"
                        : "Waiting"}
                </span>
              </li>
            ))}
          </ul>
          {phase === "decide" && uploadId && (
            <div className="result-actions">
              {failed.length > 0 && (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void uploadRunner().retryFailed()}
                >
                  Retry {failed.length} failed
                </button>
              )}
              {done > 0 && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => void uploadRunner().sortArrived()}
                >
                  {forItem ? "Add" : "Sort"} the {done} uploaded photo
                  {done === 1 ? "" : "s"}
                  {failed.length ? " without the rest" : ""}
                </button>
              )}
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => uploadRunner().discard()}
              >
                Discard
              </button>
            </div>
          )}
        </div>
      )}

      {notice && (
        <p className="note" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="note note-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

interface UploadStatusListProps {
  uploads: UploadView[];
  // Uploads this page is still sending, shown in their own panels.
  activeUploadIds: (string | null)[];
  onFinish: (uploadId: string) => void;
}

// Uploads still in flight on the server: sorting, failed, or never completed
// (a closed tab or another device). Sorted uploads show up as items instead.
export function UploadStatusList({
  uploads,
  activeUploadIds,
  onFinish,
}: UploadStatusListProps) {
  const shown = uploads.filter(
    (u) => !activeUploadIds.includes(u.id) && u.state !== "sorted",
  );
  if (!shown.length) return null;
  return (
    <section className="panel" aria-labelledby="uploads-heading">
      <h2 id="uploads-heading" className="section-label">
        Uploads
      </h2>
      <ul className="upload-status-list">
        {shown.map((u) => (
          <li key={u.id}>
            <span>
              {new Date(u.createdAt).toLocaleString()} · {u.photoCount} photo
              {u.photoCount === 1 ? "" : "s"}
              {u.itemId ? " for a listing" : ""}
            </span>
            {u.state === "sorting" && (
              <span>
                <span className="spinner small" aria-hidden="true" />{" "}
                {u.itemId ? "Adding to a listing…" : "Sorting into items…"}
              </span>
            )}
            {u.state === "failed" && (
              <span className="note-error">
                Failed: {u.error ?? "unknown error"}
              </span>
            )}
            {u.state === "uploading" && (
              <>
                <span>
                  Not finished — photos may still be arriving from another
                  device. After 24 hours without new photos it is sorted
                  automatically, or marked failed if no photos arrived.
                </span>
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={u.photoCount === 0}
                  onClick={() => onFinish(u.id)}
                >
                  {u.itemId ? "Add" : "Sort"} the {u.photoCount} photo
                  {u.photoCount === 1 ? "" : "s"} that arrived
                </button>
              </>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
