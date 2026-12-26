import type { ItemChanges } from "@/lib/server/items";
import type { ItemView } from "@/lib/types";

// Saves item edits through PATCH /api/items/:id. Edits are debounced per item
// and shown on top of the server's copy until polling returns a revision that
// includes them, so typing never jumps back to an older value.

export const SAVE_DELAY_MS = 600;
export const RETRY_DELAY_MS = 3_000;
export const MAX_SEND_TRIES = 5;
export const CONFLICT_MESSAGE = "Changed elsewhere — reloaded";
export const BUSY_MESSAGE = "Busy — try again in a moment";
export const OFFLINE_MESSAGE =
  "Couldn't reach the server — this change was not saved.";

export type SaveResult =
  | { ok: true; revision: number }
  | { ok: false; code: "CONFLICT" | "BUSY" | "ERROR"; message?: string };

export interface SaveBody {
  revision: number;
  saveId: string;
  changes: ItemChanges;
}

export interface ItemSaverDeps {
  // Throws on a network failure; resolves with the server's answer otherwise.
  send(id: string, body: SaveBody): Promise<SaveResult>;
  // Latest revision polling has seen; undefined once the item is gone.
  revisionOf(id: string): number | undefined;
  // Current server copy, updated before refresh resolves (not after a render).
  // Without a snapshot, queued edits cannot safely adopt a foreign revision.
  itemOf?(id: string): ItemView | undefined;
  // Pending edits changed; the page re-applies overlays.
  onChange(): void;
  onProblem(id: string, message: string): void;
  refresh(): void | Promise<void>;
  newId?: () => string;
  delayMs?: number;
  retryMs?: number;
}

interface Entry {
  queued: ItemChanges | null; // waiting for the debounce
  queuedRevision: number;
  queuedBase: ItemView | undefined;
  // Every change in `queued` came from the page itself (shipping defaults),
  // none from the owner.
  queuedAuto: boolean;
  sending: { changes: ItemChanges; revision: number; saveId: string; auto: boolean } | null;
  running: Promise<boolean> | null; // resolves true when the save was taken
  acked: { changes: ItemChanges; revision: number }[]; // saved, echo not polled yet
  lastRevision: number; // newest revision our own saves produced
  timer: ReturnType<typeof setTimeout> | null;
}

export function mergeChanges(
  a: ItemChanges | null,
  b: ItemChanges,
): ItemChanges {
  return { ...(a ?? {}), ...b };
}

export function applyChanges<T extends ItemView>(
  item: T,
  changes: ItemChanges,
): T {
  const next: T = { ...item, ...changes };
  if (item.listingReview && (changes.listing || changes.aiInstructions !== undefined || changes.lockedFields))
    next.listingReview = { ...item.listingReview, stale: true };
  // Editing the listing makes the price check stale (old numbers stay
  // visible), exactly as the server's updateItem does: only when there are
  // comps, or a check that is done or in flight.
  if (
    changes.listing &&
    (item.comps !== undefined ||
      item.compsStatus === "ready" ||
      item.compsStatus === "loading")
  )
    next.compsStatus = "stale";
  return next;
}

export class ItemSaver {
  private entries = new Map<string, Entry>();

  constructor(private deps: ItemSaverDeps) {}

  // `auto` marks a change the page makes on its own (shipping defaults). A
  // save made only of those that hits a conflict is dropped silently.
  edit(id: string, changes: ItemChanges, opts?: { auto?: boolean }): void {
    const e = this.entry(id);
    if (!e.queued) {
      // Overlaid edits made during a send still depend on that send's base.
      // A poll from another device must never authorize the stale payload.
      e.queuedRevision = e.sending?.revision ?? Math.max(this.deps.revisionOf(id) ?? 0, e.lastRevision);
      const base = this.deps.itemOf?.(id);
      e.queuedBase = base ? this.overlay(base) : undefined;
    }
    const auto = Boolean(opts?.auto);
    e.queuedAuto = e.queued ? e.queuedAuto && auto : auto;
    e.queued = mergeChanges(e.queued, changes);
    if (e.timer) clearTimeout(e.timer);
    e.timer = setTimeout(() => {
      e.timer = null;
      void this.send(id);
    }, this.deps.delayMs ?? SAVE_DELAY_MS);
    this.deps.onChange();
  }

  // Forget one field's unsent edit (an emptied name the server would refuse),
  // so nothing stale goes out; other queued fields are still sent.
  discard(id: string, field: keyof ItemChanges): void {
    const e = this.entries.get(id);
    if (!e?.queued || !(field in e.queued)) return;
    const rest = { ...e.queued };
    delete rest[field];
    if (Object.keys(rest).length) e.queued = rest;
    else {
      e.queued = null;
      if (e.timer) {
        clearTimeout(e.timer);
        e.timer = null;
      }
    }
    this.deps.onChange();
  }

  // The server's copy with this item's unsaved and unechoed edits on top.
  overlay<T extends ItemView>(item: T): T {
    const e = this.entries.get(item.id);
    if (!e) return item;
    let out = item;
    for (const a of e.acked)
      if (a.revision > item.revision) out = applyChanges(out, a.changes);
    if (e.sending) out = applyChanges(out, e.sending.changes);
    if (e.queued) out = applyChanges(out, e.queued);
    return out;
  }

  // Forget saved edits once polling shows a revision that includes them.
  prune(): void {
    let changed = false;
    for (const [id, e] of this.entries) {
      const revision = this.deps.revisionOf(id);
      const kept =
        revision === undefined
          ? []
          : e.acked.filter((a) => a.revision > revision);
      if (kept.length !== e.acked.length) {
        e.acked = kept;
        changed = true;
      }
      if (!e.acked.length && !e.queued && !e.sending && !e.running) this.entries.delete(id);
    }
    if (changed) this.deps.onChange();
  }

  pending(): boolean {
    for (const e of this.entries.values()) if (e.queued || e.sending) return true;
    return false;
  }

  // Send this item's edits now and wait for the server's answer. Actions that
  // change the stage (confirm, post, prepare) call this first so an edit is
  // never refused as busy right after the owner made it. Resolves false when
  // a save it waited for was refused: the caller must not act on the item,
  // because the server still holds an older copy.
  async flush(id: string): Promise<boolean> {
    const e = this.entries.get(id);
    if (!e) return true;
    if (e.timer) {
      clearTimeout(e.timer);
      e.timer = null;
    }
    let ok = true;
    while (e.running || e.queued) {
      const saved = await (e.running ?? this.send(id));
      ok = saved && ok;
    }
    return ok;
  }

  async flushAll(): Promise<boolean> {
    const results = await Promise.all(
      [...this.entries.keys()].map((id) => this.flush(id)),
    );
    return results.every(Boolean);
  }

  private entry(id: string): Entry {
    let e = this.entries.get(id);
    if (!e) {
      e = {
        queued: null,
        queuedRevision: 0,
        queuedBase: undefined,
        queuedAuto: false,
        sending: null,
        running: null,
        acked: [],
        lastRevision: 0,
        timer: null,
      };
      this.entries.set(id, e);
    }
    return e;
  }

  private send(id: string): Promise<boolean> {
    const e = this.entries.get(id);
    if (!e || !e.queued) return Promise.resolve(true);
    // One save per item at a time; the running one sends the rest after it.
    if (e.running) return e.running;
    const newId = this.deps.newId ?? (() => crypto.randomUUID());
    e.sending = { changes: e.queued, revision: e.queuedRevision, saveId: newId(), auto: e.queuedAuto };
    e.queued = null;
    e.queuedAuto = false;
    e.running = this.attempt(id, e).finally(() => {
      e.running = null;
      if (e.queued && !e.timer) void this.send(id);
    });
    return e.running;
  }

  private async attempt(id: string, e: Entry): Promise<boolean> {
    const sending = e.sending!;
    let result: SaveResult | null = null;
    for (let tries = 1; result === null; tries++) {
      try {
        result = await this.deps.send(id, {
          revision: sending.revision,
          saveId: sending.saveId,
          changes: sending.changes,
        });
      } catch {
        // Network failure: resend with the same saveId, which the server
        // answers with the stored revision if the first request did land.
        if (tries >= MAX_SEND_TRIES)
          result = { ok: false, code: "ERROR", message: OFFLINE_MESSAGE };
        else
          await new Promise((resolve) =>
            setTimeout(resolve, this.deps.retryMs ?? RETRY_DELAY_MS),
          );
      }
    }
    e.sending = null;
    if (!result.ok && result.code === "CONFLICT" && sending.auto) {
      // Drop only the page's rejected defaults, and wait for the refreshed
      // server copy before sending the owner's queued changes. Keep the
      // running save in place during that wait so debounce/flush cannot race it.
      this.deps.onChange();
      await this.deps.refresh();
      const fresh = this.deps.itemOf?.(id);
      if (e.queued && e.queuedBase && fresh && fresh.revision > sending.revision) {
        // Listing/shipping payloads replace whole fields. Rebase only when
        // every field being sent is unchanged remotely (or already equals
        // our edit); otherwise keep the original revision and let the normal
        // conflict path refuse it instead of overwriting another device.
        const unchanged = (Object.keys(e.queued) as (keyof ItemChanges)[]).every(
          (key) => JSON.stringify(fresh[key]) === JSON.stringify(e.queuedBase![key]) ||
            JSON.stringify(fresh[key]) === JSON.stringify(e.queued![key]),
        );
        if (unchanged) e.queuedRevision = fresh.revision;
      }
      this.deps.onChange();
      return true;
    }
    if (result.ok) {
      e.lastRevision = Math.max(e.lastRevision, result.revision);
      if (e.queued && e.queuedRevision === sending.revision)
        e.queuedRevision = result.revision;
      e.acked.push({ changes: sending.changes, revision: result.revision });
    } else {
      // The refused changes are dropped either way. On a conflict another
      // device changed the item, so everything unsaved goes and the server's
      // copy shows. Otherwise (busy, invalid, offline) edits made after the
      // refused ones stay queued and are sent as usual.
      if (result.code === "CONFLICT") {
        e.queued = null;
        e.queuedAuto = false;
        e.acked = [];
        if (e.timer) {
          clearTimeout(e.timer);
          e.timer = null;
        }
      }
      this.deps.onProblem(
        id,
        result.code === "CONFLICT"
          ? CONFLICT_MESSAGE
          : result.code === "BUSY"
            ? BUSY_MESSAGE
            : (result.message ?? "Could not save this change."),
      );
      this.deps.refresh();
    }
    this.deps.onChange();
    return result.ok;
  }
}
