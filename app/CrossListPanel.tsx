"use client";

import { useEffect, useState } from "react";
import { photoZip } from "@/lib/cross-list/shared";
import { mapToPoshmark, POSHMARK_MAX_PHOTOS } from "@/lib/cross-list/poshmark";
import { mapToDepop, DEPOP_MAX_PHOTOS } from "@/lib/cross-list/depop";
import type { ItemChanges } from "@/lib/server/items";
import type {
  CrossListPlatform,
  CrossListStatus,
  ItemGroup,
} from "@/lib/types";

const PLATFORMS: {
  id: CrossListPlatform;
  name: string;
  maxPhotos: number;
}[] = [
  { id: "poshmark", name: "Poshmark", maxPhotos: POSHMARK_MAX_PHOTOS },
  { id: "depop", name: "Depop", maxPhotos: DEPOP_MAX_PHOTOS },
];

type Field = [label: string, value: string];

function fieldsFor(platform: CrossListPlatform, group: ItemGroup): Field[] {
  const l = group.listing!;
  const m = platform === "poshmark" ? mapToPoshmark(l) : mapToDepop(l);
  return [
    ["Title", m.title],
    ["Description", m.description],
    ["Category", m.category],
    ...("subcategory" in m ? [["Subcategory", m.subcategory] as Field] : []),
    ["Brand", m.brand],
    ["Size", m.size],
    ["Condition", m.condition],
    ["Price", m.price === undefined ? "" : m.price.toFixed(2)],
    ["Color", m.color],
  ];
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

// The same 2400 px copy eBay receives, served by the app.
async function uploadCopy(
  photoId: string,
): Promise<{ mediaType: string; data: string }> {
  const res = await fetch(`/api/photos/${photoId}/upload`);
  if (!res.ok) throw new Error(`Could not load a photo (${res.status}).`);
  const blob = await res.blob();
  return { mediaType: blob.type || "image/jpeg", data: await blobToBase64(blob) };
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <button
      type="button"
      className="btn-ghost"
      aria-label={`Copy ${label}`}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
        } catch {
          /* clipboard blocked */
        }
      }}
    >
      {copied ? "✓ Copied" : `📋 ${label}`}
    </button>
  );
}

interface CrossListPanelProps {
  group: ItemGroup;
  onGroupEdit: (id: string, changes: ItemChanges) => void;
}

export function CrossListPanel({ group, onGroupEdit }: CrossListPanelProps) {
  const [open, setOpen] = useState(false);
  const [zipping, setZipping] = useState<CrossListPlatform | null>(null);
  const [zipError, setZipError] = useState("");
  const crossList = group.crossList ?? {};
  const setStatus = (p: CrossListPlatform, status?: CrossListStatus) => {
    const next = { ...crossList };
    if (status) next[p] = status;
    else delete next[p];
    onGroupEdit(group.id, { crossList: next });
  };

  const downloadPhotos = async (p: CrossListPlatform, limit: number) => {
    setZipping(p);
    setZipError("");
    try {
      const images = [];
      for (const id of group.photoIds.slice(0, limit))
        images.push(await uploadCopy(id));
      if (!images.length) throw new Error("This item has no photos.");
      const { saveAs } = await import("file-saver");
      saveAs(await photoZip(images, limit), `${group.sku}-${p}-photos.zip`);
    } catch (e) {
      setZipError((e as Error).message);
    } finally {
      setZipping(null);
    }
  };

  const summary = PLATFORMS.filter((p) => crossList[p.id])
    .map(
      (p) =>
        `${p.name} ${crossList[p.id]!.status === "listed" ? "✓" : "skipped"}`,
    )
    .join(" · ");

  return (
    <section className="cross-list">
      <button
        type="button"
        className="cross-list-toggle"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span>{open ? "▾" : "▸"} Cross-list to Poshmark &amp; Depop</span>
        <span className="cross-list-summary">{summary}</span>
      </button>
      {open && !!group.listing?.review_flags?.length && (
        <p className="size-warning">
          ⚠️ This listing has flagged defects the description doesn&rsquo;t
          mention. Review them (Flagged for you) before cross-listing.
        </p>
      )}
      {open &&
        PLATFORMS.map((p) => {
          const fields = fieldsFor(p.id, group);
          const state = crossList[p.id];
          const photoCount = Math.min(group.photoIds.length, p.maxPhotos);
          return (
            <div className="cross-list-platform" key={p.id}>
              <div className="cross-list-head">
                <strong>{p.name}</strong>
                {state && (
                  <span className={`cross-list-status ${state.status}`}>
                    {state.status === "listed" ? "✓ Listed" : "Skipped"}
                    {state.url && (
                      <>
                        {" · "}
                        <a
                          href={state.url}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          View ↗
                        </a>
                      </>
                    )}
                  </span>
                )}
              </div>
              <dl className="cross-list-fields">
                {fields
                  .filter(([, v]) => v)
                  .map(([label, value]) => (
                    <div key={label}>
                      <dt>{label}</dt>
                      <dd title={value}>{value}</dd>
                      <CopyButton text={value} label={label.toLowerCase()} />
                    </div>
                  ))}
              </dl>
              {!fields.find(([k]) => k === "Price")![1] && (
                <p className="size-warning">
                  ⚠️ No price yet — set one above before cross-listing.
                </p>
              )}
              <div className="copy-row">
                <CopyButton
                  text={fields
                    .filter(([, v]) => v)
                    .map(([k, v]) => `${k}: ${v}`)
                    .join("\n")}
                  label="all fields"
                />
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={!photoCount || zipping !== null}
                  onClick={() => void downloadPhotos(p.id, p.maxPhotos)}
                >
                  {zipping === p.id
                    ? "Zipping…"
                    : `⬇️ ${photoCount} photos (ZIP, max ${p.maxPhotos})`}
                </button>
              </div>
              <div className="copy-row">
                {state ? (
                  <>
                    {state.status === "listed" && (
                      <input
                        type="text"
                        inputMode="url"
                        className="cross-list-url"
                        aria-label={`${p.name} listing URL`}
                        placeholder="Listing URL (optional)"
                        defaultValue={state.url ?? ""}
                        onBlur={(e) => {
                          const url = e.target.value.trim();
                          if (url !== (state.url ?? ""))
                            setStatus(p.id, {
                              status: "listed",
                              ...(url ? { url } : {}),
                            });
                        }}
                      />
                    )}
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => setStatus(p.id)}
                    >
                      Undo
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => setStatus(p.id, { status: "listed" })}
                    >
                      ✓ Mark listed
                    </button>
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => setStatus(p.id, { status: "skipped" })}
                    >
                      Skip
                    </button>
                  </>
                )}
              </div>
            </div>
          );
        })}
      {zipError && <p className="post-result err">⚠️ {zipError}</p>}
    </section>
  );
}
