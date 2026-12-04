"use client";

// The photo upload in progress in this tab. It lives in a module-level store,
// not in a component, so moving between screens neither stops it nor loses
// its progress, its "some photos failed" decision, or the tab-close guard.
// UploadPanel is only its view.

import { useSyncExternalStore } from "react";
import { apiJson, apiPost } from "@/lib/api-client";
import {
  photoContentType,
  putPhoto,
  runUploads,
  selectPhotoFiles,
  type PhotoUploadState,
} from "@/lib/upload-client";
import type { UploadView } from "@/lib/types";

export interface UploadFile {
  name: string;
  type: string;
  size: number;
}

export interface UploadRow<F extends UploadFile = UploadFile> {
  photoId: string;
  file: F;
  state: PhotoUploadState;
  loaded: number;
  error?: string;
}

// idle → uploading → (decide, when some photos failed) → completing → idle
export type UploadPhase = "idle" | "uploading" | "decide" | "completing";

export interface UploadRunnerState<F extends UploadFile = UploadFile> {
  phase: UploadPhase;
  uploadId: string | null;
  // The item the photos are for (null = sort them). Kept after the upload
  // ends, so each screen shows only its own upload's notice and error.
  itemId: string | null;
  rows: UploadRow<F>[];
  error: string;
  notice: string;
}

export interface UploadRunnerDeps<F extends UploadFile> {
  createUpload: (itemId: string | null) => Promise<{ id: string }>;
  putPhoto: (
    uploadId: string,
    row: UploadRow<F>,
    onProgress: (loaded: number) => void,
  ) => Promise<void>;
  completeUpload: (uploadId: string) => Promise<void>;
  newPhotoId: () => string;
  retryDelayMs?: number;
}

export const IDLE_UPLOAD: UploadRunnerState<never> = Object.freeze({
  phase: "idle",
  uploadId: null,
  itemId: null,
  rows: [],
  error: "",
  notice: "",
}) as UploadRunnerState<never>;

export class UploadRunner<F extends UploadFile = UploadFile> {
  private state: UploadRunnerState<F> = IDLE_UPLOAD;
  private listeners = new Set<() => void>();
  private serverListeners = new Set<() => void>();

  constructor(private deps: UploadRunnerDeps<F>) {}

  getState = (): UploadRunnerState<F> => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  // Called whenever the server's uploads or photos changed because of this
  // runner (photos arrived, the upload was completed or given up).
  onServerChange(listener: () => void): () => void {
    this.serverListeners.add(listener);
    return () => this.serverListeners.delete(listener);
  }

  // Closing the tab now would lose photos not yet sent.
  busy(): boolean {
    return this.state.phase !== "idle";
  }

  // With `itemId`, the photos are added to that item instead of sorted.
  async start(files: F[], itemId: string | null = null): Promise<void> {
    if (!files.length || this.busy()) return;
    const { accepted, rejected } = selectPhotoFiles(files);
    this.set({ itemId, error: rejected.join(" "), notice: "" });
    if (!accepted.length) return;
    // Busy from here, so a second choice of files is ignored and the tab
    // stays guarded while the upload is created.
    this.set({ phase: "uploading", uploadId: null, itemId, rows: [] });
    let upload: { id: string };
    try {
      upload = await this.deps.createUpload(itemId);
    } catch (e) {
      this.set({ phase: "idle", error: errorText(e) });
      return;
    }
    const rows: UploadRow<F>[] = accepted.map((file) => ({
      photoId: this.deps.newPhotoId(),
      file,
      state: "waiting",
      loaded: 0,
    }));
    this.set({ uploadId: upload.id, rows });
    await this.send(upload.id, rows);
  }

  // Send the photos that failed again.
  async retryFailed(): Promise<void> {
    const { phase, uploadId, rows } = this.state;
    if (phase !== "decide" || !uploadId) return;
    const failed = rows.filter((r) => r.state === "failed");
    if (failed.length) await this.send(uploadId, failed);
  }

  // Sort the photos that arrived, without the ones that failed.
  async sortArrived(): Promise<void> {
    const { phase, uploadId } = this.state;
    if (phase !== "decide" || !uploadId) return;
    await this.complete(uploadId);
  }

  // Give up on this upload in this tab: the panel takes new photos again and
  // stops guarding the tab. The server upload stays as it is — it shows under
  // Uploads, where the photos that did arrive can be sorted, and housekeeping
  // closes it after 24 hours.
  discard(): void {
    if (this.state.phase !== "decide") return;
    const arrived = this.state.rows.filter((r) => r.state === "done").length;
    this.set({
      phase: "idle",
      uploadId: null,
      rows: [],
      error: "",
      notice:
        arrived > 0
          ? `Upload discarded here. The ${arrived} photo${arrived === 1 ? "" : "s"} that arrived stay${arrived === 1 ? "s" : ""} with it under Uploads.`
          : "Upload discarded.",
    });
    this.serverChanged();
  }

  private async send(uploadId: string, batch: UploadRow<F>[]): Promise<void> {
    this.set({ phase: "uploading" });
    const result = await runUploads(
      batch,
      (row) =>
        this.deps.putPhoto(uploadId, row, (loaded) =>
          this.updateRow(row.photoId, { loaded }),
        ),
      {
        retryDelayMs: this.deps.retryDelayMs,
        onState: (photoId, state, message) =>
          this.updateRow(photoId, {
            state,
            error: message,
            ...(state === "sending" ? { loaded: 0 } : {}),
          }),
      },
    );
    this.serverChanged();
    if (result.failed.length) this.set({ phase: "decide" });
    else await this.complete(uploadId);
  }

  private async complete(uploadId: string): Promise<void> {
    this.set({ phase: "completing", error: "" });
    try {
      await this.deps.completeUpload(uploadId);
      this.set({
        phase: "idle",
        uploadId: null,
        rows: [],
        // The listing's page shows photos for an item arriving from the
        // server's own state instead.
        notice: this.state.itemId
          ? ""
          : "Photos uploaded. The server is sorting them into items — you can close this tab now.",
      });
    } catch (e) {
      this.set({ phase: "decide", error: errorText(e) });
    }
    this.serverChanged();
  }

  private updateRow(photoId: string, patch: Partial<UploadRow<F>>): void {
    this.set({
      rows: this.state.rows.map((r) =>
        r.photoId === photoId ? { ...r, ...patch } : r,
      ),
    });
  }

  private set(patch: Partial<UploadRunnerState<F>>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  private serverChanged(): void {
    for (const l of this.serverListeners) l();
  }
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

// ── This tab's runner ─────────────────────────────────────

let shared: UploadRunner<File> | null = null;

export function uploadRunner(): UploadRunner<File> {
  if (shared) return shared;
  const runner = new UploadRunner<File>({
    createUpload: (itemId) =>
      apiJson<UploadView>(
        apiPost("/api/uploads", itemId ? { itemId } : {}),
        "Could not start the upload.",
      ),
    putPhoto: (uploadId, row, onProgress) =>
      putPhoto(uploadId, row.photoId, row.file, photoContentType(row.file), onProgress),
    completeUpload: async (uploadId) => {
      await apiJson(
        apiPost(`/api/uploads/${uploadId}/complete`),
        "Could not finish the upload.",
      );
    },
    newPhotoId: () => crypto.randomUUID(),
  });
  // Closing the tab mid-upload loses the photos not yet sent, so ask first —
  // on every screen, not only the one the upload was started from.
  const warn = (e: BeforeUnloadEvent) => {
    e.preventDefault();
    e.returnValue = "";
  };
  let guarded = false;
  runner.subscribe(() => {
    if (runner.busy() === guarded) return;
    guarded = runner.busy();
    if (guarded) window.addEventListener("beforeunload", warn);
    else window.removeEventListener("beforeunload", warn);
  });
  shared = runner;
  return runner;
}

const subscribe = (listener: () => void) => uploadRunner().subscribe(listener);
const snapshot = () => uploadRunner().getState();
const serverSnapshot = () => IDLE_UPLOAD as UploadRunnerState<File>;

// This tab's upload, re-rendering on every change. Idle while server rendering.
export function useUploadRunner(): UploadRunnerState<File> {
  return useSyncExternalStore(subscribe, snapshot, serverSnapshot);
}
