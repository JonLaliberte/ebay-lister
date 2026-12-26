"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  clearAccountOptions,
  loadAccountOptions,
} from "@/lib/account-options-client";
import {
  ApiError,
  apiDelete,
  apiJson,
  apiPatch,
  apiPost,
  readJson,
} from "@/lib/api-client";
import { ItemSaver, type SaveResult } from "@/lib/item-saver";
import {
  compareItems,
  inboxPhotos,
  listingEditable,
  moveTargets,
  uploadsNeedingReview,
} from "@/lib/item-filters";
import { isEditable } from "@/lib/item-stage";
import { syncShoeSizeSpecifics } from "@/lib/ebay/shoe-size";
import { rewriteInputs, sameRewriteInputs } from "@/lib/rewrite-inputs";
import { applyShippingDefaults } from "@/lib/shipping-defaults";
import { uploadRunner } from "@/lib/upload-runner";
import { useServerState } from "@/lib/use-server-state";
import type { AccountOptions } from "@/lib/ebay/publish";
import type { RewriteProposal } from "@/lib/server/item-actions";
import type { ItemChanges } from "@/lib/server/items";
import type {
  ItemView,
  ListingResult,
  PhotoView,
  UploadView,
} from "@/lib/types";
import type { ItemActions, RewriteApplied } from "@/app/item-actions";

const STAGE_MESSAGE = "This item can't be changed at this stage.";
// POST /api/items/post-ready takes at most this many ids per request.
const POST_READY_MAX_IDS = 500;
const REWRITE_CHANGED_MESSAGE =
  "The listing changed while it was being rewritten, so the rewrite was not applied.";
const UNSAVED_MESSAGE =
  "A change was not saved (see the note on the item), so nothing was started.";

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface Lister {
  loaded: boolean;
  error: string | null;
  reviewsEnabled: boolean;
  pausedReason: string | null;
  activeJobs: number;
  refresh: () => Promise<void>;
  // Server rows with this tab's unsaved edits on top, in SKU order.
  items: ItemView[];
  itemById: Map<string, ItemView>;
  photoById: (id: string) => PhotoView | undefined;
  uploads: UploadView[]; // newest first
  allPhotos: PhotoView[];
  reviewUploads: UploadView[];
  inbox: PhotoView[];
  targets: ItemView[];
  ebayConnected: boolean;
  options?: AccountOptions;
  optionsError: string;
  reloadOptions: () => void;
  notices: Record<string, string>;
  // Items whose last edit the server refused (their notice says why); the
  // refused change is not on the server.
  saveFailed: ReadonlySet<string>;
  message: { ok: boolean; text: string } | null;
  setMessage: (m: { ok: boolean; text: string } | null) => void;
  report: (e: unknown) => void;
  saving: boolean; // some edit is not on the server yet
  actions: ItemActions;
  flush: (id: string) => Promise<boolean>;
  rename: (id: string, name: string) => void;
  editLocationNote: (id: string, note: string) => void;
  blurSave: (id: string) => void;
  movePhoto: (photoId: string, to: string) => Promise<void>; // to: item id or "orphans"
  reorderPhoto: (itemId: string, from: number, to: number) => Promise<void>;
  toggleAnalysis: (photoId: string, selected: boolean) => void;
  removePhoto: (photoId: string) => void;
  addItem: (uploadId: string | null) => Promise<ItemView>;
  newItemFor: (photo: PhotoView) => Promise<void>;
  deleteItem: (id: string) => Promise<boolean>;
  deleteItems: (ids: string[]) => Promise<number>;
  confirm: (id: string) => Promise<void>;
  confirmAll: (uploadId: string) => Promise<void>;
  retry: (id: string) => void;
  rewrite: (id: string) => Promise<void>;
  post: (id: string) => Promise<void>;
  postAll: (ids: string[]) => Promise<void>;
  finishUpload: (uploadId: string) => void;
  resume: () => void;
}

const ListerContext = createContext<Lister | null>(null);

export function useLister(): Lister {
  const value = useContext(ListerContext);
  if (!value) throw new Error("useLister must be used inside <ListerProvider>.");
  return value;
}

export function ListerProvider({ children }: { children: ReactNode }) {
  const server = useServerState();
  const { refresh, itemOf } = server;
  const [ebayConnected, setEbayConnected] = useState(false);
  // Per-item messages: refused posts, save conflicts, failed actions.
  const [notices, setNotices] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(
    null,
  );
  const [overlayVersion, bumpOverlay] = useReducer((n: number) => n + 1, 0);
  // Items whose name field the owner has emptied. A blank name is never sent
  // (the server needs one); the field shows empty until a name is typed, and
  // leaving it empty puts the saved name back.
  const [blankNames, setBlankNames] = useState<ReadonlySet<string>>(new Set());
  const [options, setOptions] = useState<AccountOptions>();
  const [optionsError, setOptionsError] = useState("");

  const [saveFailed, setSaveFailed] = useState<ReadonlySet<string>>(new Set());

  const notify = useCallback(
    (id: string, text: string) => setNotices((n) => ({ ...n, [id]: text })),
    [],
  );
  const markSaveFailed = useCallback(
    (id: string, failed: boolean) =>
      setSaveFailed((prev) => {
        if (prev.has(id) === failed) return prev;
        const next = new Set(prev);
        if (failed) next.add(id);
        else next.delete(id);
        return next;
      }),
    [],
  );
  const clearNotice = useCallback(
    (id: string) => {
      markSaveFailed(id, false);
      setNotices((n) => {
        if (!(id in n)) return n;
        const next = { ...n };
        delete next[id];
        return next;
      });
    },
    [markSaveFailed],
  );

  // One saver for the app's lifetime. Read merged poll snapshots directly,
  // including after a refresh whose React render has not happened yet.
  const [saver] = useState(
    () =>
      new ItemSaver({
        send: async (id, body): Promise<SaveResult> => {
          const res = await apiPatch(`/api/items/${id}`, body);
          const data = await readJson(res);
          if (res.ok) return { ok: true, revision: Number(data.revision) };
          const code = data.code;
          if (res.status === 409 && (code === "CONFLICT" || code === "BUSY"))
            return { ok: false, code };
          return {
            ok: false,
            code: "ERROR",
            message:
              res.status === 409 && code === "STAGE"
                ? STAGE_MESSAGE
                : typeof data.error === "string"
                  ? data.error
                  : `Could not save (${res.status}).`,
          };
        },
        revisionOf: (id) => itemOf(id)?.revision,
        itemOf,
        onChange: () => bumpOverlay(),
        onProblem: (id, text) => {
          markSaveFailed(id, true);
          notify(id, text);
        },
        refresh,
      }),
  );

  useEffect(() => saver.prune(), [saver, server.items]);

  // Closing the tab would lose edits not yet sent to the server.
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (!saver.pending()) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [saver]);

  // Photos arriving from this tab's upload (it keeps running on every screen).
  useEffect(() => uploadRunner().onServerChange(() => void refresh()), [refresh]);

  const flush = useCallback((id: string) => saver.flush(id), [saver]);
  // Save these items' pending edits; false when a save was refused.
  const flushItems = useCallback(
    async (ids: string[]) =>
      (await Promise.all(ids.map((id) => saver.flush(id)))).every(Boolean),
    [saver],
  );

  const items = useMemo(
    () =>
      Object.values(server.items)
        .map((i) => {
          const shown = saver.overlay(i);
          return blankNames.has(i.id) ? { ...shown, name: "" } : shown;
        })
        .sort(compareItems),
    // overlayVersion: the saver's overlay changed without new server rows.
    [server.items, saver, overlayVersion, blankNames],
  );
  const itemById = useMemo(
    () => new Map(items.map((i) => [i.id, i] as const)),
    [items],
  );
  const photoById = useCallback(
    (id: string): PhotoView | undefined => server.photos[id],
    [server.photos],
  );
  const uploads = useMemo(
    () =>
      Object.values(server.uploads).sort((a, b) =>
        b.createdAt.localeCompare(a.createdAt),
      ),
    [server.uploads],
  );
  const allPhotos = useMemo(() => Object.values(server.photos), [server.photos]);
  const reviewUploads = useMemo(
    () => uploadsNeedingReview(uploads, items),
    [uploads, items],
  );
  // The inbox leaves out photos of an upload still arriving or being sorted
  // (none is in an item yet) and of an upload in review, whose board lists them.
  const inbox = useMemo(() => {
    const inReview = new Set(reviewUploads.map((u) => u.id));
    return inboxPhotos(allPhotos).filter((p) => {
      const state = server.uploads[p.uploadId]?.state;
      return (
        state !== "uploading" && state !== "sorting" && !inReview.has(p.uploadId)
      );
    });
  }, [allPhotos, reviewUploads, server.uploads]);
  const targets = useMemo(() => moveTargets(items), [items]);

  // Keep eBay connection status in sync (also after Settings connects).
  useEffect(() => {
    const check = () =>
      fetch("/api/ebay/status", { cache: "no-store" })
        .then((r) => r.json())
        .then((d) => setEbayConnected(Boolean(d.connected)))
        .catch(() => setEbayConnected(false));
    check();
    window.addEventListener("focus", check);
    window.addEventListener("ebay-connection-changed", check);
    return () => {
      window.removeEventListener("focus", check);
      window.removeEventListener("ebay-connection-changed", check);
    };
  }, []);

  // eBay business policies, for shipping defaults and the bulk shipping picker.
  // A request counter drops a response that settles after a newer load
  // started (e.g. disconnecting while a fetch is in flight): only the
  // latest request's result is applied.
  const optionsRequest = useRef(0);
  const loadOptions = useCallback(async (fresh = false) => {
    const requestId = ++optionsRequest.current;
    setOptions(undefined);
    try {
      const value = await loadAccountOptions(fresh);
      if (optionsRequest.current === requestId) {
        setOptions(value);
        setOptionsError("");
      }
    } catch (e) {
      if (optionsRequest.current === requestId) setOptionsError(errorText(e));
    }
  }, []);
  useEffect(() => {
    if (!ebayConnected) {
      optionsRequest.current++;
      setOptions(undefined);
      return;
    }
    void loadOptions();
    const changed = () => {
      clearAccountOptions();
      void loadOptions();
    };
    window.addEventListener("ebay-connection-changed", changed);
    return () => window.removeEventListener("ebay-connection-changed", changed);
  }, [ebayConnected, loadOptions]);

  // Run one server action, then pull fresh state whether it worked or not.
  const act = useCallback(
    async <T,>(request: Promise<Response>, fallback: string): Promise<T> => {
      try {
        return await apiJson<T>(request, fallback);
      } finally {
        void refresh();
      }
    },
    [refresh],
  );
  const report = useCallback(
    (e: unknown) => setMessage({ ok: false, text: errorText(e) }),
    [],
  );

  // ── Edits (debounced PATCH /api/items/:id) ──────────────
  // `auto` marks saves the app makes on its own (shipping defaults); they
  // leave the item's notice alone, since the owner has not acted, and one
  // that hits a conflict is dropped silently (see ItemSaver.edit).
  const edit = (id: string, changes: ItemChanges, opts?: { auto?: boolean }) => {
    if (!opts?.auto) clearNotice(id);
    saver.edit(id, changes, opts);
  };

  const setBlankName = (id: string, blank: boolean) =>
    setBlankNames((prev) => {
      if (prev.has(id) === blank) return prev;
      const next = new Set(prev);
      if (blank) next.add(id);
      else next.delete(id);
      return next;
    });

  const blurSave = (id: string) => {
    setBlankName(id, false);
    void saver.flush(id);
  };

  const rename = (id: string, name: string) => {
    const item = itemById.get(id);
    if (!item || !isEditable(item.stage)) return;
    const blank = !name.trim();
    setBlankName(id, blank);
    // Backspacing to empty queued "Coa", "Co", "C" on the way; drop the last
    // one so blurring an empty field shows the stored name, not "C".
    if (blank) saver.discard(id, "name");
    else edit(id, { name });
  };

  const editLocationNote = (id: string, locationNote: string) => {
    const item = itemById.get(id);
    if (item && (isEditable(item.stage) || item.stage === "posted"))
      edit(id, { locationNote });
  };

  const editListing = (id: string, patch: Partial<ListingResult>) => {
    const item = itemById.get(id);
    if (!item?.listing || !listingEditable(item)) return;
    edit(id, {
      listing: {
        ...item.listing,
        ...patch,
        ...(patch.size !== undefined
          ? {
              // Shoe categories: US Shoe Size / Shoe Width follow the edited
              // size (EU/UK converted to US).
              item_specifics: syncShoeSizeSpecifics(
                {
                  ...item.listing,
                  size: patch.size,
                  item_specifics: { ...item.listing.item_specifics, Size: patch.size },
                },
                item.preparation?.aspects ?? [],
              ),
              evidence: {},
              evidencePhotoIds: {},
            }
          : {}),
      },
    });
  };

  const groupEdit = (
    id: string,
    changes: ItemChanges,
    opts?: { auto?: boolean },
  ) => {
    const item = itemById.get(id);
    if (!item) return;
    // A posted item keeps only its cross-list progress and location note editable.
    const allowed =
      item.stage === "posted"
        ? Object.keys(changes).every(
            (k) => k === "crossList" || k === "locationNote",
          )
        : isEditable(item.stage);
    if (allowed) edit(id, changes, opts);
  };

  // Fill the usual policies into written items that have none yet. The saved
  // value round-trips unchanged, so this settles after one save per item.
  const groupEditRef = useRef(groupEdit);
  groupEditRef.current = groupEdit;
  useEffect(() => {
    if (!options) return;
    for (const i of items) {
      if (!listingEditable(i)) continue;
      const shipping = applyShippingDefaults(i.shipping ?? {}, options);
      if (JSON.stringify(shipping) !== JSON.stringify(i.shipping ?? {}))
        groupEditRef.current(i.id, { shipping }, { auto: true });
    }
  }, [items, options]);

  // ── Photos ──────────────────────────────────────────────
  // A move bumps both items' revisions, so their pending edits go first;
  // otherwise a just-typed rename would come back as a conflict.
  const movePhoto = async (photoId: string, to: string) => {
    const itemId = to === "orphans" ? null : to;
    const from = server.photos[photoId]?.itemId ?? null;
    const affected = [from, itemId].filter((x): x is string => x !== null);
    try {
      if (!(await flushItems(affected))) throw new Error(UNSAVED_MESSAGE);
      await act(
        apiPatch(`/api/photos/${photoId}`, { itemId }),
        "Could not move the photo.",
      );
    } catch (e) {
      report(e);
    }
  };

  const reorderPhoto = async (itemId: string, from: number, to: number) => {
    const photoId = itemById.get(itemId)?.photoIds[from];
    if (!photoId || from === to) return;
    try {
      if (!(await flushItems([itemId]))) throw new Error(UNSAVED_MESSAGE);
      await act(
        apiPatch(`/api/photos/${photoId}`, { itemId, position: to }),
        "Could not reorder the photos.",
      );
    } catch (e) {
      report(e);
    }
  };

  const toggleAnalysis = (photoId: string, selected: boolean) => {
    void act(
      apiPatch(`/api/photos/${photoId}`, { analysisSelected: selected }),
      "Could not update the photo.",
    ).catch(report);
  };

  const removePhoto = (photoId: string) => {
    void act(
      apiPatch(`/api/photos/${photoId}`, { removed: true }),
      "Could not remove the photo.",
    ).catch(report);
  };

  // ── Items ───────────────────────────────────────────────
  const addItem = (uploadId: string | null) =>
    act<ItemView>(
      apiPost("/api/items", { uploadId: uploadId ?? undefined, name: "New item" }),
      "Could not add an item.",
    );

  const newItemFor = async (photo: PhotoView) => {
    try {
      const item = await addItem(photo.uploadId);
      await act(
        apiPatch(`/api/photos/${photo.id}`, { itemId: item.id }),
        "Could not move the photo.",
      );
    } catch (e) {
      report(e);
    }
  };

  const deleteItem = async (id: string): Promise<boolean> => {
    try {
      await act(apiDelete(`/api/items/${id}`), "Could not delete the item.");
      return true;
    } catch (e) {
      notify(id, errorText(e));
      return false;
    }
  };

  const deleteItems = async (ids: string[]): Promise<number> => {
    let deleted = 0;
    for (const id of ids) if (await deleteItem(id)) deleted++;
    setMessage({
      ok: deleted === ids.length,
      text:
        deleted === ids.length
          ? `Deleted ${deleted} listing${deleted === 1 ? "" : "s"}. Their photos are in the inbox on New listing.`
          : `Deleted ${deleted} of ${ids.length}. See the note on each one that was kept.`,
    });
    return deleted;
  };

  // Each action that starts server work saves the item's pending edits
  // first and stops if one was refused; the save's notice stays visible.
  const confirm = async (id: string) => {
    clearNotice(id);
    try {
      if (!(await saver.flush(id))) return;
      await act(apiPost(`/api/items/${id}/confirm`), "Could not confirm this item.");
    } catch (e) {
      notify(id, errorText(e));
    }
  };

  const confirmAll = async (uploadId: string) => {
    try {
      const ids = items
        .filter((i) => i.uploadId === uploadId && i.stage === "grouped")
        .map((i) => i.id);
      if (!(await flushItems(ids))) throw new Error(UNSAVED_MESSAGE);
      const r = await act<{ confirmed: number }>(
        apiPost(`/api/uploads/${uploadId}/confirm-all`),
        "Could not confirm these items.",
      );
      setMessage({
        ok: true,
        text: `Writing ${r.confirmed} listing${r.confirmed === 1 ? "" : "s"} on the server. Follow them under Listings.`,
      });
    } catch (e) {
      report(e);
    }
  };

  const retry = (id: string) => {
    clearNotice(id);
    void act(apiPost(`/api/items/${id}/retry`), "Could not retry this item.").catch(
      (e) => notify(id, errorText(e)),
    );
  };

  // Pending edits are saved first so a refused save is reported, not silently
  // overwritten by the new listing.
  const rewrite = async (id: string) => {
    clearNotice(id);
    try {
      if (!(await saver.flush(id))) return;
      await act(apiPost(`/api/items/${id}/rewrite`), "Could not rewrite this listing.");
    } catch (e) {
      notify(id, errorText(e));
    }
  };

  const prepare = async (id: string) => {
    if (!(await saver.flush(id))) throw new Error(UNSAVED_MESSAGE);
    await act(apiPost(`/api/items/${id}/prepare`), "Could not prepare this item.");
  };

  const recheckPrices = async (id: string) => {
    if (!(await saver.flush(id))) throw new Error(UNSAVED_MESSAGE);
    await act(
      apiPost(`/api/items/${id}/recheck-prices`),
      "Could not re-check prices.",
    );
  };

  // Saves pending edits first: the search is built from the stored listing.
  const checkSoldPrices = async (id: string) => {
    clearNotice(id);
    try {
      if (!(await saver.flush(id))) return;
      await act(apiPost(`/api/items/${id}/sold-comps`), "Could not check sold prices.");
    } catch (e) {
      notify(id, errorText(e));
    }
  };

  // Applies the proposal on top of the listing as it is when the answer
  // arrives (the server's latest copy plus this tab's unsaved edits), not as
  // it was when the button was pressed, so a price changed during the request
  // survives. Only the title and description change, and only while every
  // field the text was written from (title, size, condition, specifics…)
  // still matches; newer values from this tab or another win. Resolves once
  // the save is taken.
  const rewriteWithComps = async (id: string): Promise<RewriteApplied> => {
    if (!(await saver.flush(id))) throw new Error(UNSAVED_MESSAGE);
    const r = await act<RewriteProposal>(
      apiPost(`/api/items/${id}/rewrite-with-comps`),
      "Could not rewrite this listing.",
    );
    const base = itemOf(id);
    const latest = base ? saver.overlay(base) : undefined;
    if (
      !latest?.listing ||
      !listingEditable(latest) ||
      !sameRewriteInputs(rewriteInputs(latest.listing), r.from)
    )
      throw new Error(REWRITE_CHANGED_MESSAGE);
    edit(id, { listing: { ...latest.listing, title: r.title, description: r.description } });
    // The saver reports why a save was refused on the item; here it only
    // matters that the rewrite is not on the server.
    if (!(await saver.flush(id)))
      throw new Error("The rewrite was not saved (see the note on the item).");
    return {
      references: r.references,
      before: { title: r.from.title, description: r.from.description },
      after: { title: r.title, description: r.description },
    };
  };

  const post = async (id: string) => {
    clearNotice(id);
    try {
      if (!(await saver.flush(id))) return;
      await act(apiPost(`/api/items/${id}/post`), "Could not start posting.");
    } catch (e) {
      const issues =
        e instanceof ApiError && Array.isArray(e.body.issues)
          ? (e.body.issues as string[])
          : null;
      notify(id, issues ? `Not ready to post: ${issues.join("; ")}` : errorText(e));
    }
  };

  // Always sends the ids shown as ready: without ids the server posts only
  // `ready` items, while the app also counts failed posts that can go again.
  const postAll = async (ids: string[]) => {
    try {
      if (!(await flushItems(ids))) throw new Error(UNSAVED_MESSAGE);
      let queued = 0;
      const skipped: { id: string; issues: string[] }[] = [];
      for (let i = 0; i < ids.length; i += POST_READY_MAX_IDS) {
        const r = await act<{
          queued: number;
          skipped: { id: string; issues: string[] }[];
        }>(
          apiPost("/api/items/post-ready", {
            ids: ids.slice(i, i + POST_READY_MAX_IDS),
          }),
          "Could not start posting.",
        );
        queued += r.queued;
        skipped.push(...r.skipped);
      }
      for (const s of skipped)
        notify(s.id, `Not ready to post: ${s.issues.join("; ")}`);
      setMessage({
        ok: true,
        text: `Posting ${queued} item${queued === 1 ? "" : "s"} to eBay on the server.${
          skipped.length
            ? ` ${skipped.length} skipped — see the note on each.`
            : ""
        }`,
      });
    } catch (e) {
      report(e);
    }
  };

  // ── Uploads and queue ───────────────────────────────────
  const finishUpload = (uploadId: string) => {
    void act(
      apiPost(`/api/uploads/${uploadId}/complete`),
      "Could not finish the upload.",
    ).catch(report);
  };

  const resume = () => {
    void act(apiPost("/api/queue/resume"), "Could not resume.").catch(report);
  };

  const actions: ItemActions = {
    onEdit: editListing,
    onGroupEdit: groupEdit,
    onRename: rename,
    onBlurSave: blurSave,
    onRetry: retry,
    onPost: (id) => void post(id),
    onConfirm: (id) => void confirm(id),
    onPrepare: prepare,
    onReview: async (id) => {
      clearNotice(id);
      try {
        if (!(await saver.flush(id))) throw new Error(UNSAVED_MESSAGE);
        await act(apiPost(`/api/items/${id}/review`), "Could not start the review.");
      } catch (e) {
        notify(id, errorText(e));
      }
    },
    onRecheckPrices: recheckPrices,
    onCheckSoldPrices: checkSoldPrices,
    onRewriteWithComps: rewriteWithComps,
    onToggleAnalysis: toggleAnalysis,
  };

  const value: Lister = {
    loaded: server.loaded,
    error: server.error,
    reviewsEnabled: server.reviewsEnabled,
    pausedReason: server.pausedReason,
    activeJobs: server.activeJobs,
    refresh,
    items,
    itemById,
    photoById,
    uploads,
    allPhotos,
    reviewUploads,
    inbox,
    targets,
    ebayConnected,
    options,
    optionsError,
    reloadOptions: () => void loadOptions(true),
    notices,
    saveFailed,
    message,
    setMessage,
    report,
    saving: saver.pending(),
    actions,
    flush,
    rename,
    editLocationNote,
    blurSave,
    movePhoto,
    reorderPhoto,
    toggleAnalysis,
    removePhoto,
    addItem,
    newItemFor,
    deleteItem,
    deleteItems,
    confirm,
    confirmAll,
    retry,
    rewrite,
    post,
    postAll,
    finishUpload,
    resume,
  };

  return <ListerContext.Provider value={value}>{children}</ListerContext.Provider>;
}
