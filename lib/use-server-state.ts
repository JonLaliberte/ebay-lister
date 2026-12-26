"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ItemView, PhotoView, ServerState, UploadView } from "@/lib/types";
import { watchAccess } from "@/lib/api-client";

// Poll quickly while the server is working, slowly when it is idle.
export const FAST_POLL_MS = 3_000;
export const SLOW_POLL_MS = 30_000;

// Everything the page knows about the server, keyed by id. `since` is the
// server time of the last reply; sending it back makes the next poll return
// only rows that changed after it.
export interface ClientState {
  since: string | null;
  items: Record<string, ItemView>;
  photos: Record<string, PhotoView>;
  uploads: Record<string, UploadView>;
  reviewsEnabled: boolean;
  pausedReason: string | null;
  activeJobs: number;
}

export const EMPTY_STATE: ClientState = {
  since: null,
  items: {},
  photos: {},
  uploads: {},
  reviewsEnabled: false,
  pausedReason: null,
  activeJobs: 0,
};

const isOlder = (next: string, current: string) =>
  Date.parse(next) < Date.parse(current);

// Fold one poll reply into the previous state without changing it. Replies
// overlap (the server looks back 2 s past `since`), so merging is by id and
// repeating a row is harmless; a row older than the copy already held loses.
export function mergeState(prev: ClientState, next: ServerState): ClientState {
  const items = { ...prev.items };
  for (const item of next.items) {
    const current = items[item.id];
    if (!current || !isOlder(item.updatedAt, current.updatedAt))
      items[item.id] = item;
  }
  for (const id of next.deletedItemIds) delete items[id];

  const photos = { ...prev.photos };
  for (const photo of next.photos) photos[photo.id] = photo;
  for (const id of next.removedPhotoIds) delete photos[id];

  const uploads = { ...prev.uploads };
  for (const upload of next.uploads) {
    const current = uploads[upload.id];
    if (!current || !isOlder(upload.updatedAt, current.updatedAt))
      uploads[upload.id] = upload;
  }

  return {
    since: next.now,
    items,
    photos,
    uploads,
    reviewsEnabled: next.reviewsEnabled,
    pausedReason: next.pausedReason,
    activeJobs: next.activeJobs,
  };
}

export function pollDelay(
  state: Pick<ClientState, "activeJobs" | "uploads">,
): number {
  const busy =
    state.activeJobs > 0 ||
    Object.values(state.uploads).some(
      (u) => u.state === "uploading" || u.state === "sorting",
    );
  return busy ? FAST_POLL_MS : SLOW_POLL_MS;
}

export interface ServerStateHook {
  items: Record<string, ItemView>;
  photos: Record<string, PhotoView>;
  uploads: Record<string, UploadView>;
  reviewsEnabled: boolean;
  pausedReason: string | null;
  activeJobs: number;
  loaded: boolean;
  error: string | null;
  // Poll now; resolves once a reply that started after this call is merged.
  refresh: () => Promise<void>;
  // Read the merged snapshot synchronously, even before React renders it.
  itemOf: (id: string) => ItemView | undefined;
}

export function useServerState(): ServerStateHook {
  const [state, setState] = useState<ClientState>(EMPTY_STATE);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stateRef = useRef<ClientState>(EMPTY_STATE);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlight = useRef(false);
  const again = useRef(false);
  const alive = useRef(true);
  const waiters = useRef<(() => void)[]>([]);

  const poll = useCallback(async (): Promise<void> => {
    // One request at a time; a refresh during a poll runs right after it.
    if (inFlight.current) {
      again.current = true;
      return;
    }
    inFlight.current = true;
    if (timer.current) clearTimeout(timer.current);
    let delay = pollDelay(stateRef.current);
    try {
      const since = stateRef.current.since;
      const res = watchAccess(
        await fetch(
          since ? `/api/state?since=${encodeURIComponent(since)}` : "/api/state",
          { cache: "no-store" },
        ),
      );
      if (!res.ok)
        throw new Error(`The server did not answer (${res.status}). Retrying…`);
      const next = mergeState(stateRef.current, (await res.json()) as ServerState);
      stateRef.current = next;
      delay = pollDelay(next);
      if (alive.current) {
        setState(next);
        setLoaded(true);
        setError(null);
      }
    } catch (e) {
      if (alive.current)
        setError(
          e instanceof Error && e.message.startsWith("The server")
            ? e.message
            : "Can't reach the server. Retrying…",
        );
    } finally {
      inFlight.current = false;
    }
    if (!alive.current) return;
    if (again.current) {
      again.current = false;
      return poll();
    }
    for (const resolve of waiters.current.splice(0)) resolve();
    timer.current = setTimeout(() => void poll(), delay);
  }, []);

  const refresh = useCallback(
    () =>
      new Promise<void>((resolve) => {
        waiters.current.push(resolve);
        void poll();
      }),
    [poll],
  );

  useEffect(() => {
    alive.current = true;
    void poll();
    const onFocus = () => void poll();
    window.addEventListener("focus", onFocus);
    return () => {
      alive.current = false;
      window.removeEventListener("focus", onFocus);
      if (timer.current) clearTimeout(timer.current);
      for (const resolve of waiters.current.splice(0)) resolve();
    };
  }, [poll]);

  const itemOf = useCallback((id: string) => stateRef.current.items[id], []);

  return {
    items: state.items,
    photos: state.photos,
    uploads: state.uploads,
    reviewsEnabled: state.reviewsEnabled,
    pausedReason: state.pausedReason,
    activeJobs: state.activeJobs,
    loaded,
    error,
    refresh,
    itemOf,
  };
}
