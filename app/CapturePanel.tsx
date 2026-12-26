"use client";

import { useRef } from "react";
import { captureSession, useCaptureSession, type Shot } from "@/lib/capture-session";

const SHOT_LABEL: Record<Shot["state"], string> = {
  waiting: "Waiting",
  sending: "Sending…",
  done: "✓ Sent",
  failed: "Failed",
  removing: "Removing…",
};

const plural = (n: number) => `${n} photo${n === 1 ? "" : "s"}`;

// The way out for shots the server refused. Also shown by the app shell, on
// screens without the panel (or when the photos' listing was deleted).
export function FailedShots() {
  const failed = useCaptureSession().shots.filter((x) => x.state === "failed");
  if (!failed.length) return null;
  return (
    <p className="note note-error" role="alert">
      {plural(failed.length)} could not be sent: {failed[0].error}{" "}
      <button type="button" className="btn-ghost" onClick={() => captureSession().retryFailed()}>
        Retry
      </button>{" "}
      <button type="button" className="btn-ghost" onClick={() => captureSession().removeFailed()}>
        Leave out
      </button>
    </p>
  );
}

interface CapturePanelProps {
  itemId?: string | null; // photos go to this listing instead of being sorted
  disabled?: boolean; // can't start here now
  confirmStart?: () => boolean;
}

// Take photos one at a time with the phone's camera, all into one open batch
// (lib/capture-session.ts). Starting is only offered on touch devices, but an
// open session always shows.
export function CapturePanel({
  itemId = null,
  disabled = false,
  confirmStart,
}: CapturePanelProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const agreed = useRef(false);
  const s = useCaptureSession();
  const ours = s.itemId === itemId;

  if (s.open && !ours)
    return (
      <p className="field-hint">
        To take photos here, first finish the batch you have open (at the top of
        this page).
      </p>
    );

  const take = () => {
    if (!s.open && !agreed.current && confirmStart) {
      if (!confirmStart()) return;
      agreed.current = true;
    }
    inputRef.current?.click();
  };
  const done = () => {
    agreed.current = false;
    captureSession().finish();
  };
  const shots = s.shots.filter((x) => x.state !== "removing");
  const removing = s.shots.length - shots.length;
  const failed = shots.filter((x) => x.state === "failed");
  const waiting = shots.filter((x) => x.state === "waiting" || x.state === "sending").length;
  const unsaved = shots.some((x) => x.state !== "done" && !x.saved);

  return (
    <div className="capture">
      {s.open && (
        <div aria-live="polite">
          <strong>
            {plural(shots.length)} in this {itemId ? "session" : "batch"}
            {waiting ? ` · ${waiting} still to send` : shots.length && !failed.length ? " · all sent" : ""}
            {failed.length ? ` · ${failed.length} failed` : ""}
            {removing ? ` · removing ${removing}` : ""}
          </strong>
          {s.retrying && (
            <p className="note">
              {s.retrying} It tries again on its own
              {removing ? "." : unsaved
                ? ". Keep this page open: this phone could not save every photo."
                : "; photos not sent yet are saved on this phone."}{" "}
              <button type="button" className="btn-ghost" onClick={() => captureSession().wake()}>
                Try now
              </button>
            </p>
          )}
        </div>
      )}
      {s.open && shots.length > 0 && (
        <ul className="capture-shots" aria-label="Photos taken">
          {shots.map((x, i) => (
            <li key={x.photoId} className={x.state}>
              {x.thumb ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={x.thumb} alt={`Shot ${i + 1}`} />
              ) : (
                <span className="thumb-pending">Photo {i + 1}</span>
              )}
              <button
                type="button"
                className="capture-remove"
                aria-label={`Remove shot ${i + 1}`}
                disabled={s.completing}
                onClick={() => {
                  if (window.confirm(`Remove shot ${i + 1} from this ${itemId ? "session" : "batch"}?`))
                    captureSession().remove(x.photoId);
                }}
              >
                ×
              </button>
              {SHOT_LABEL[x.state]}
            </li>
          ))}
        </ul>
      )}
      <FailedShots />
      <div className={`capture-buttons${s.open ? "" : " capture-start"}`}>
        {s.finishing ? (
          <>
            <button type="button" className="btn btn-primary" disabled>
              {failed.length && !waiting ? "Waiting for the failed photos" : "Finishing…"}
            </button>
            {!s.completing && (
              <button type="button" className="btn btn-ghost" onClick={() => captureSession().keepOpen()}>
                Keep taking photos
              </button>
            )}
          </>
        ) : (
          <>
            {(s.open || !disabled) && (
              <button type="button" className="btn btn-primary" disabled={!s.loaded} onClick={take}>
                📷 {s.resumed ? "Continue taking photos" : "Take photo"}
              </button>
            )}
            {s.open && (
              <button type="button" className="btn btn-ghost" onClick={done}>
                Done
              </button>
            )}
          </>
        )}
      </div>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        capture="environment"
        hidden
        onChange={(e) => {
          void captureSession().add(Array.from(e.target.files ?? []), itemId);
          e.target.value = "";
        }}
      />
      {ours && s.notice && (
        <p className="note" role="status">
          {s.notice}
        </p>
      )}
      {ours && s.error && (
        <p className="note note-error" role="alert">
          {s.error}
        </p>
      )}
      {ours && s.removalError && (
        <p className="note note-error" role="alert">
          {s.removalError}
        </p>
      )}
    </div>
  );
}
