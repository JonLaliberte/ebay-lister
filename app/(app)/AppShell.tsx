"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, type ReactNode } from "react";
import { FailedShots } from "@/app/CapturePanel";
import { captureSession, useCaptureSession } from "@/lib/capture-session";
import { useUploadRunner } from "@/lib/upload-runner";
import { useLister } from "./lister-context";
import { Sidebar } from "./Sidebar";

// This tab's upload keeps running while the owner is on another screen; say
// so there, and say when it needs a decision back on New listing.
function UploadStatus() {
  const { phase, rows, itemId } = useUploadRunner();
  const pathname = usePathname();
  // Where the upload is shown: New listing, or the listing it adds photos to.
  const home = itemId ? `/listings/${itemId}` : "/listings/new";
  if (phase === "idle" || pathname === home) return null;
  const done = rows.filter((r) => r.state === "done").length;
  const failed = rows.filter((r) => r.state === "failed").length;
  return (
    <p className={`note${phase === "decide" ? " note-error" : ""}`} role="status" aria-label="Photo upload">
      {phase === "decide"
        ? `${failed ? `${failed} photo${failed === 1 ? "" : "s"} did not upload.` : "The upload did not finish."} `
        : phase === "completing"
          ? "Finishing the photo upload… "
          : `Uploading photos: ${done} of ${rows.length} sent. Keep this tab open until it finishes. `}
      <Link href={home}>
        {phase === "decide" ? `Retry, ${itemId ? "add" : "sort"} or discard` : "See the upload"}
      </Link>
    </p>
  );
}

// Keeps the "Take photos" session going on every screen: picks it up after a
// reload, notices when its upload was finished elsewhere, and shows it on the
// screens that don't have its panel.
function CaptureStatus() {
  const l = useLister();
  const { refresh, flush } = l;
  const { open, uploadId, itemId, shots, finishing, completing, error, removalError, retrying } = useCaptureSession();
  const pathname = usePathname();
  useEffect(() => {
    // Attaching photos bumps the listing's revision, so an edit still waiting
    // to be saved would be refused as a conflict; save it first.
    captureSession().setBeforeComplete(flush);
    void captureSession().restore();
    return captureSession().onServerChange(() => void refresh());
  }, [refresh, flush]);
  const state = l.uploads.find((u) => u.id === uploadId)?.state;
  useEffect(() => {
    if (uploadId && state && state !== "uploading") captureSession().closedOnServer(uploadId);
  }, [uploadId, state]);

  const home = itemId ? `/listings/${itemId}` : "/listings/new";
  // Deleted while the session was open: its page, and the panel there, are gone.
  const listingGone = itemId !== null && l.loaded && !l.itemById.has(itemId);
  if (!open || (pathname === home && !listingGone)) return null;
  const kept = shots.filter((s) => s.state !== "removing");
  const waiting = kept.filter((s) => s.state !== "done").length;
  return (
    <div className="note" role="status" aria-label="Taking photos">
      {finishing ? "Finishing" : "You have"} an open batch of {kept.length} photo
      {kept.length === 1 ? "" : "s"}
      {itemId ? " for a listing" : ""}
      {waiting ? `, ${waiting} not sent yet` : ""}.{" "}
      {listingGone ? (
        <>That listing was deleted; tap Done and its photos go to the inbox on New listing. </>
      ) : (
        <Link href={home}>{finishing ? "See it" : "Continue taking photos"}</Link>
      )}{" "}
      {!finishing && !completing && (
        <button type="button" className="btn-ghost" onClick={() => captureSession().finish()}>
          Done
        </button>
      )}
      {error && <p role="alert">{error}</p>}
      {removalError && <p role="alert">{removalError}</p>}
      {kept.length !== shots.length && retrying && <p role="alert">{retrying}</p>}
      <FailedShots />
    </div>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const { loaded, error, pausedReason, message, setMessage, resume } = useLister();
  return (
    <div className="app-shell">
      <Sidebar />
      <main className="app-main">
        {pausedReason && (
          <div className="banner" role="alert">
            <span>
              <strong>Work is paused.</strong> {pausedReason}
            </span>
            <button type="button" className="btn btn-ghost" onClick={resume}>
              Resume
            </button>
          </div>
        )}
        {error && (
          <p className="note note-error" role="status">
            {error}
          </p>
        )}
        <UploadStatus />
        <CaptureStatus />
        {message && (
          <p className={`note${message.ok ? "" : " note-error"}`} role={message.ok ? "status" : "alert"}>
            {message.text}{" "}
            <button type="button" className="btn-ghost" onClick={() => setMessage(null)}>
              Dismiss
            </button>
          </p>
        )}
        {loaded ? children : <p role="status">Loading your listings…</p>}
      </main>
    </div>
  );
}
