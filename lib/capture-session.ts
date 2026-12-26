"use client";

// A "Take photos" session: one upload kept open while the owner takes photos
// one at a time, so every shot lands in the same batch (or listing). Shots are
// saved on the phone first, sent in the order they were taken, and retried
// until the server has them; Done then completes the upload, which starts the
// sorting once. Like lib/upload-runner this is a module-level store, so moving
// between screens keeps it going, and it is restored after a reload.

import { useSyncExternalStore } from "react";
import { ApiError, apiDelete, apiJson, apiPost } from "@/lib/api-client";
import {
  indexedDbCaptureStore,
  type CaptureStore,
  type SavedSession,
  type SavedShot,
} from "@/lib/capture-store";
import type { UploadView } from "@/lib/types";
import {
  photoContentType,
  putPhoto,
  selectPhotoFiles,
  UploadPutError,
} from "@/lib/upload-client";

export type ShotState = "waiting" | "sending" | "done" | "failed" | "removing";

export interface Shot {
  photoId: string;
  seq: number;
  name: string;
  type: string;
  size: number;
  thumb?: string;
  state: ShotState;
  error?: string;
  saved: boolean; // survives a reload
  attempts: number; // times the server answered with an error
  attempted?: boolean; // the server may have received a PUT
}

export interface CaptureState {
  loaded: boolean; // the phone's storage has been read
  open: boolean;
  resumed: boolean; // restored after a reload, nothing taken since
  uploadId: string | null;
  // The listing the photos are for (null = sort them). Kept after the session
  // ends, so each screen shows only its own notice.
  itemId: string | null;
  finishing: boolean; // Done was tapped; completes once every shot is sent
  completing: boolean; // the server is being told right now
  shots: Shot[];
  retrying: string; // why sending is paused; it is tried again by itself
  error: string;
  removalError: string;
  notice: string;
}

export interface CaptureDeps {
  store: CaptureStore;
  // One tab works on a session at a time: false when another tab has it.
  claim: (sessionId: string) => Promise<boolean>;
  release: (sessionId: string) => void;
  createUpload: (itemId: string | null) => Promise<{ id: string }>;
  putPhoto: (uploadId: string, shot: Shot, bytes: Blob, signal: AbortSignal) => Promise<void>;
  removePhoto: (uploadId: string, photoId: string) => Promise<void>;
  completeUpload: (uploadId: string) => Promise<void>;
  newPhotoId: () => string;
  newSessionId: () => string;
  makeThumb?: (photo: Blob) => Promise<string | undefined>;
  retryDelaysMs?: number[];
}

export const NO_CAPTURE: CaptureState = Object.freeze({
  loaded: false,
  open: false,
  resumed: false,
  uploadId: null,
  itemId: null,
  finishing: false,
  completing: false,
  shots: [],
  retrying: "",
  error: "",
  removalError: "",
  notice: "",
}) as CaptureState;

const RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 30_000];
// A shot the server keeps answering with an error stops holding up the rest.
export const MAX_SERVER_ERRORS = 5;
const CLOSED_NOTICE =
  "That batch was already finished, so photos not sent yet go into a new one.";

type Step = "more" | "idle" | "retry";

export class CaptureSession {
  private state: CaptureState = NO_CAPTURE;
  private listeners = new Set<() => void>();
  private serverListeners = new Set<() => void>();
  private photos = new Map<string, Blob>(); // unsent shots only
  private ready = new Set<string>(); // saved, or known not to be savable
  private sending: { photoId: string; controller: AbortController } | null = null;
  private removalWrites = new Map<string, Promise<boolean>>();
  private closedUploadId: string | null = null;
  private id = "";
  private startedAt = 0;
  private writes: Promise<unknown> = Promise.resolve();
  private beforeComplete: (itemId: string) => Promise<boolean> = async () => true;
  private restoring: Promise<void> | null = null;
  private pumping = false;
  private pumpAgain = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retries = 0;
  private lastSeq = 0;

  constructor(private deps: CaptureDeps) {}

  getState = (): CaptureState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  onServerChange(listener: () => void): () => void {
    this.serverListeners.add(listener);
    return () => this.serverListeners.delete(listener);
  }

  // Runs right before a listing's photos are attached, however Done was
  // tapped. False: something wasn't saved, so don't attach them yet.
  setBeforeComplete(check: (itemId: string) => Promise<boolean>): void {
    this.beforeComplete = check;
  }

  // Closing the page now would lose a shot that is neither sent nor saved.
  atRisk(): boolean {
    return this.removalWrites.size > 0 ||
      this.state.shots.some((s) => s.state !== "done" && !s.saved);
  }

  // Picks up the session a reload interrupted. Safe to call repeatedly.
  restore(): Promise<void> {
    return (this.restoring ??= this.load());
  }

  private async load(): Promise<void> {
    const { store, claim, release } = this.deps;
    try {
      const saved = await store.sessions();
      saved.sort((a, b) => a.startedAt - b.startedAt);
      for (const { id } of saved) {
        if (!(await claim(id))) continue; // open in another tab
        // Read again: that tab may have finished it just before closing.
        const session = (await store.sessions()).find((s) => s.id === id);
        const shots = session ? await store.shots(id) : [];
        if (session && (session.uploadId || shots.some((s) => s.bytes))) {
          this.adopt(session, shots);
          break;
        }
        await store.deleteShots(shots.map((s) => s.photoId));
        await store.deleteSession(id);
        release(id);
      }
    } catch {
      // No usable storage (private browsing): sessions still work, but each
      // shot says it is not saved until it is sent.
    }
    this.set({ loaded: true });
    void this.pump();
  }

  private adopt(session: SavedSession, shots: SavedShot[]): void {
    shots.sort((a, b) => a.seq - b.seq);
    this.lastSeq = shots.at(-1)?.seq ?? 0;
    const unsent: [string, Blob][] = [];
    for (const s of shots)
      if (s.bytes) unsent.push([s.photoId, new Blob([s.bytes], { type: s.type })]);
    for (const [photoId, photo] of unsent) this.photos.set(photoId, photo);
    this.id = session.id;
    this.startedAt = session.startedAt;
    this.set({
      open: true,
      resumed: true,
      uploadId: session.uploadId,
      itemId: session.itemId,
      finishing: session.finishing,
      shots: shots.map(({ bytes, removing, sessionId: _, ...s }) => ({
        ...s,
        state: removing ? "removing" : bytes ? "waiting" : "done",
        attempted: !!session.uploadId,
        saved: true,
        attempts: 0,
      })),
    });
    // On its own: decoding a long queue must not hold up new shots.
    void (async () => {
      for (const [photoId, photo] of unsent) await this.addThumb(photoId, photo);
    })();
  }

  // Adds shots to the open session, or starts one (for `itemId`, if given).
  async add(files: File[], itemId: string | null = null): Promise<void> {
    if (!files.length) return;
    await this.restore();
    const { accepted, rejected } = selectPhotoFiles(files);
    this.set({ error: rejected.join(" ") });
    if (!accepted.length) return;
    if (!this.state.open) {
      const id = (this.id = this.deps.newSessionId());
      this.startedAt = Date.now();
      // Before anything is saved, so no other tab picks the new session up.
      void this.write(() => this.deps.claim(id));
      this.set({ open: true, uploadId: null, itemId, shots: [], removalError: "" });
    }
    this.set({ resumed: false, notice: "" });
    await Promise.all(accepted.map((file) => this.addOne(file)));
  }

  private async addOne(file: File): Promise<void> {
    const shot: Shot = {
      photoId: this.deps.newPhotoId(),
      seq: (this.lastSeq = Math.max(this.lastSeq + 1, Date.now())),
      name: file.name,
      type: photoContentType(file),
      size: file.size,
      state: "waiting",
      saved: false,
      attempts: 0,
    };
    this.photos.set(shot.photoId, file);
    this.set({ shots: [...this.state.shots, shot] });
    try {
      const bytes = await file.arrayBuffer();
      if (!this.photos.has(shot.photoId)) return;
      await this.saveShot(shot, bytes);
      this.update(shot.photoId, { saved: true });
    } catch {
      // Out of space or no storage: it is still sent from memory.
    }
    // Only now, so marking it sent can't be overtaken by the save above.
    if (!this.photos.has(shot.photoId)) return;
    this.ready.add(shot.photoId);
    void this.pump();
    await this.addThumb(shot.photoId, file);
  }

  private async addThumb(photoId: string, photo: Blob): Promise<void> {
    const thumb = await this.deps.makeThumb?.(photo).catch(() => undefined);
    if (thumb) this.update(photoId, { thumb });
  }

  // Done: completes the batch as soon as every shot has been sent.
  finish(): void {
    if (!this.state.open || this.state.finishing) return;
    this.set({ finishing: true });
    void this.saveSession();
    this.wake();
  }

  // Changed their mind while shots were still being sent.
  keepOpen(): void {
    if (!this.state.finishing || this.state.completing) return;
    this.set({ finishing: false });
    void this.saveSession();
  }

  // Try again now (the connection returned, or the page came back).
  wake(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    void this.pump();
  }

  retryFailed(): void {
    for (const s of this.state.shots)
      if (s.state === "failed")
        this.update(s.photoId, { state: "waiting", error: undefined, attempts: 0 });
    this.wake();
  }

  removeFailed(): void {
    for (const shot of this.state.shots)
      if (shot.state === "failed") this.remove(shot.photoId);
  }

  remove(photoId: string): void {
    const shot = this.state.shots.find((s) => s.photoId === photoId);
    if (!shot || shot.state === "removing" || this.state.completing) return;
    this.update(photoId, { state: "removing", error: undefined });
    this.photos.delete(photoId);
    this.ready.delete(photoId);
    if (this.sending?.photoId === photoId) this.sending.controller.abort();
    const write = this.saveRemoval(shot);
    this.removalWrites.set(photoId, write);
    void write.then((saved) => {
      if (saved) this.removalWrites.delete(photoId);
    });
    this.wake();
  }

  private saveRemoval(shot: Shot): Promise<boolean> {
    const { photoId } = shot;
    const write = this.state.uploadId && shot.attempted
      ? this.saveShot({ ...shot, state: "removing" }, null)
      : this.write(() => this.deps.store.deleteShots([photoId]));
    // A phone with unavailable storage can still remove a memory-only shot.
    return write.then(() => true, () =>
      !this.state.shots.some((s) => s.photoId === photoId && s.saved),
    );
  }

  // The server says this upload no longer takes photos (finished on another
  // device, or by the 24-hour rule).
  closedOnServer(uploadId: string): void {
    if (!this.state.open || this.state.uploadId !== uploadId || this.state.completing)
      return;
    if (this.state.shots.some((s) => s.state === "removing")) {
      this.closedUploadId = uploadId;
      return;
    }
    this.closeBatch(CLOSED_NOTICE, "That batch was already finished.");
    this.wake();
  }

  // One worker: shots go one at a time, so the server keeps their order.
  private async pump(): Promise<void> {
    this.pumpAgain = true;
    if (this.pumping || this.retryTimer) return;
    this.pumping = true;
    try {
      while (this.pumpAgain) {
        this.pumpAgain = false;
        let step: Step;
        while ((step = await this.step()) === "more") this.retries = 0;
        if (step === "retry") {
          const delays = this.deps.retryDelaysMs ?? RETRY_DELAYS_MS;
          const delay = delays[Math.min(this.retries++, delays.length - 1)];
          this.retryTimer = setTimeout(() => this.wake(), delay);
          return;
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  private async step(): Promise<Step> {
    const { open, shots, uploadId, finishing } = this.state;
    if (!open) return "idle";
    const removing = shots.find((s) => s.state === "removing");
    if (removing) return this.removePending(uploadId, removing);
    if (uploadId && this.closedUploadId === uploadId) {
      this.closeBatch(CLOSED_NOTICE, "That batch was already finished.");
      return "more";
    }
    const next = shots.find(
      (s) => s.state === "waiting" && (s.saved || this.ready.has(s.photoId)),
    );
    if (next) return uploadId ? this.send(uploadId, next) : this.create();
    if (finishing && shots.every((s) => s.state === "done"))
      return this.complete(uploadId);
    return "idle";
  }

  private async removePending(uploadId: string | null, shot: Shot): Promise<Step> {
    const { photoId } = shot;
    const write = this.removalWrites.get(photoId);
    if (write) {
      if (!(await write) && !(await this.saveRemoval(shot))) {
        return this.pause(new Error("Could not remove the photo from this phone."));
      }
      this.removalWrites.delete(photoId);
    }
    if (uploadId && shot.attempted) {
      try {
        await this.deps.removePhoto(uploadId, photoId);
      } catch (e) {
        const code = e instanceof ApiError ? e.body.code : "";
        const message = `Could not remove the photo. ${errorText(e)}`;
        if (code === "CLOSED" || code === "NOT_FOUND") {
          this.set({ removalError: message });
          this.closeBatch(CLOSED_NOTICE, "");
          return "more";
        }
        if (code !== "STAGE" && code !== "PHOTO_MOVED" && code !== "PHOTO_CLAIMED")
          return this.pause(new Error(message));
        this.set({
          removalError: code === "STAGE" ? `${message} Any copy sent stays in the upload.` : message,
        });
      }
      // The stored marker contains no photo bytes. If cleanup fails here,
      // a reload can safely repeat the DELETE.
      this.forget([shot]);
      this.serverChanged();
    }
    this.set({
      shots: this.state.shots.filter((s) => s.photoId !== photoId),
      retrying: "",
    });
    if (!this.state.shots.length && !this.state.uploadId) this.closeBatch("", "");
    return "more";
  }

  private async create(): Promise<Step> {
    const { itemId } = this.state;
    try {
      const { id } = await this.deps.createUpload(itemId);
      this.set({ uploadId: id, retrying: "" });
      await this.saveSession();
      this.serverChanged();
      return "more";
    } catch (e) {
      const gone =
        e instanceof ApiError && (e.status === 404 || e.body.code === "STAGE");
      if (itemId && gone) {
        this.set({
          itemId: null,
          notice:
            "The listing was deleted or posted, so these photos go into a new batch.",
        });
        await this.saveSession();
        return "more";
      }
      return this.pause(e);
    }
  }

  private async send(uploadId: string, shot: Shot): Promise<Step> {
    const { photoId } = shot;
    const photo = this.photos.get(photoId);
    if (!photo) {
      this.update(photoId, { state: "failed", error: "The photo is no longer on this phone." });
      return "more";
    }
    const controller = new AbortController();
    this.sending = { photoId, controller };
    this.update(photoId, { state: "sending", attempted: true, error: undefined });
    try {
      await this.deps.putPhoto(uploadId, shot, photo, controller.signal);
    } catch (e) {
      if (controller.signal.aborted) return "more";
      const { status, code, retryable } =
        e instanceof UploadPutError ? e : { status: 0, code: "", retryable: true };
      // PHOTO_CLAIMED: it did arrive, in the batch that has closed since.
      if (code !== "PHOTO_CLAIMED") {
        this.update(photoId, { state: "waiting" });
        if (status === 409 || status === 404) {
          this.closedOnServer(uploadId);
          return "more";
        }
        // Signed out: kept until the owner has signed in again.
        if (status === 401) return this.pause(e);
        const attempts = shot.attempts + (status ? 1 : 0);
        if (retryable && attempts < MAX_SERVER_ERRORS) {
          this.update(photoId, { attempts });
          return this.pause(e);
        }
        this.update(photoId, { state: "failed", error: errorText(e) });
        return "more";
      }
    } finally {
      this.sending = null;
    }
    if (controller.signal.aborted) return "more";
    this.update(photoId, { state: "done" });
    this.set({ retrying: "" });
    this.photos.delete(photoId);
    this.ready.delete(photoId);
    const sent = this.state.shots.find((s) => s.photoId === photoId);
    if (sent) await this.saveShot(sent, null).catch(() => {});
    this.serverChanged();
    return "more";
  }

  private async complete(uploadId: string | null): Promise<Step> {
    this.set({ completing: true, error: "" });
    const { itemId } = this.state;
    if (itemId && !(await this.beforeComplete(itemId).catch(() => false))) {
      this.set({
        completing: false,
        finishing: false,
        error: "A change to the listing was not saved, so its photos were not added yet. Tap Done to add them.",
      });
      await this.saveSession();
      return "idle";
    }
    try {
      if (uploadId) await this.deps.completeUpload(uploadId);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) {
        this.set({ completing: false });
        return this.pause(e);
      }
    }
    this.closeBatch(
      CLOSED_NOTICE,
      !uploadId || this.state.itemId
        ? ""
        : "Photos uploaded. The server is sorting them into items — you can close this page now.",
    );
    this.serverChanged();
    // Another session may be waiting on this phone (from a tab since closed).
    if (!this.state.open) {
      this.set({ loaded: false });
      this.restoring = this.load();
    }
    return "more";
  }

  // This upload takes no more photos. Shots it didn't get stay in the session
  // for a new upload; with none, the session is over.
  private closeBatch(leftoverNotice: string, endNotice: string): void {
    this.closedUploadId = null;
    const left = this.state.shots
      .filter((s) => s.state !== "done" && s.state !== "removing")
      .map((s) => ({ ...s, attempted: false }));
    this.forget(this.state.shots.filter((s) => s.state === "done" || s.state === "removing"));
    this.set({
      open: left.length > 0,
      uploadId: null,
      finishing: left.length > 0 && this.state.finishing && !this.state.completing,
      completing: false,
      shots: left,
      retrying: "",
      notice: left.length ? leftoverNotice : endNotice,
    });
    if (left.length) {
      void this.saveSession();
      return;
    }
    const { id } = this;
    void this.write(() => this.deps.store.deleteSession(id))
      .catch(() => {})
      .then(() => this.deps.release(id));
  }

  private pause(e: unknown): Step {
    this.set({ retrying: errorText(e) });
    return "retry";
  }

  private forget(shots: Shot[]): void {
    const ids = shots.map((s) => s.photoId);
    for (const id of ids) {
      this.photos.delete(id);
      this.ready.delete(id);
      this.removalWrites.delete(id);
    }
    void this.write(() => this.deps.store.deleteShots(ids)).catch(() => {});
  }

  private async saveSession(): Promise<void> {
    if (!this.state.open) return;
    const session = this.savedSession();
    await this.write(() => this.deps.store.saveSession(session)).catch(() => {});
  }

  private saveShot(shot: Shot, bytes: ArrayBuffer | null): Promise<void> {
    const { photoId, seq, name, type, size, thumb } = shot;
    const saved = {
      photoId, sessionId: this.id, seq, name, type, size, thumb, bytes,
      removing: shot.state === "removing",
    };
    return this.write(() => this.deps.store.saveShot(saved, this.savedSession()));
  }

  private savedSession(): SavedSession {
    const { uploadId, itemId, finishing } = this.state;
    return { id: this.id, startedAt: this.startedAt, uploadId, itemId, finishing };
  }

  // One at a time and in order, so an older copy never lands last.
  private write<T>(change: () => Promise<T>): Promise<T> {
    const done = this.writes.then(change);
    this.writes = done.catch(() => {});
    return done;
  }

  private update(photoId: string, patch: Partial<Shot>): void {
    this.set({
      shots: this.state.shots.map((s) =>
        s.photoId === photoId ? { ...s, ...patch } : s,
      ),
    });
  }

  private set(patch: Partial<CaptureState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  private serverChanged(): void {
    for (const l of this.serverListeners) l();
  }
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

// ── This page's session ───────────────────────────────────

const THUMB_PX = 200;
// Give up on a request that moves no bytes for this long, and send it again.
const STALL_MS = 60_000;

// A small copy for the page: showing dozens of full-size photos could make a
// phone run out of memory and reload.
async function makeThumb(photo: Blob): Promise<string | undefined> {
  const bitmap = await createImageBitmap(photo, { resizeWidth: THUMB_PX });
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
  bitmap.close();
  return canvas.toDataURL("image/jpeg", 0.7);
}

// A tab holds a Web Lock for its session; the browser drops it with the tab.
// The wait lets a reload take over from the page it replaces. A browser
// without locks just shares the session, which is safe to send twice.
const CLAIM_WAIT_MS = 1_500;
const heldLocks = new Map<string, () => void>();

function claimSession(id: string): Promise<boolean> {
  if (!navigator.locks) return Promise.resolve(true);
  return new Promise((resolve) => {
    const waited = new AbortController();
    const timer = setTimeout(() => waited.abort(), CLAIM_WAIT_MS);
    navigator.locks
      .request(`lister-capture-${id}`, { signal: waited.signal }, () => {
        clearTimeout(timer);
        resolve(true);
        return new Promise<void>((release) => heldLocks.set(id, release));
      })
      .catch(() => resolve(false));
  });
}

let shared: CaptureSession | null = null;

export function captureSession(): CaptureSession {
  if (shared) return shared;
  const session = new CaptureSession({
    store: indexedDbCaptureStore(),
    claim: claimSession,
    release: (id) => {
      heldLocks.get(id)?.();
      heldLocks.delete(id);
    },
    createUpload: (itemId) =>
      apiJson<UploadView>(
        apiPost("/api/uploads", itemId ? { itemId } : {}),
        "Could not start the upload.",
      ),
    putPhoto: (uploadId, shot, bytes, signal) =>
      putPhoto(uploadId, shot.photoId, bytes, shot.type, () => {}, STALL_MS, signal),
    removePhoto: async (uploadId, photoId) => {
      await apiJson(
        apiDelete(`/api/uploads/${uploadId}/photos/${photoId}`),
        "Could not remove the photo from the upload.",
      );
    },
    completeUpload: async (uploadId) => {
      await apiJson(
        apiPost(`/api/uploads/${uploadId}/complete`),
        "Could not finish the upload.",
      );
    },
    newPhotoId: () => crypto.randomUUID(),
    newSessionId: () => crypto.randomUUID(),
    makeThumb,
  });
  window.addEventListener("online", () => session.wake());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") session.wake();
  });
  window.addEventListener("beforeunload", (e) => {
    if (!session.atRisk()) return;
    e.preventDefault();
    e.returnValue = "";
  });
  shared = session;
  return session;
}

const subscribe = (listener: () => void) => captureSession().subscribe(listener);
const snapshot = () => captureSession().getState();
const serverSnapshot = () => NO_CAPTURE;

export function useCaptureSession(): CaptureState {
  return useSyncExternalStore(subscribe, snapshot, serverSnapshot);
}
