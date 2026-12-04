"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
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
