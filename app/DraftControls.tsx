"use client";
import { useState, useRef, useEffect } from "react";
import type { ItemGroup, ListingResult, PhotoView } from "@/lib/types";
import type { ItemChanges } from "@/lib/server/items";
import type { AccountOptions } from "@/lib/ebay/publish";
import { applyShippingDefaults } from "@/lib/shipping-defaults";
import { requestText } from "@/lib/text-dialog";
import { loadAccountOptions } from "@/lib/account-options-client";
import { clientIssues } from "@/lib/item-filters";
import { evidencePhotoNumbers } from "@/lib/photo-evidence";
import { specificLock } from "@/lib/listing-locks";
import { LockToggle } from "@/app/LockToggle";
import { isStandardSizeAspect } from "@/lib/ebay/aspects";
interface Props {
  group: ItemGroup;
  photoById: (id: string) => PhotoView | undefined;
  onGroupEdit: (
    id: string,
    changes: ItemChanges,
    opts?: { auto?: boolean },
  ) => void;
  onPrepare: (id: string) => Promise<void>;
  onRecheckPrices: (id: string) => Promise<void>;
  onToggleAnalysis: (photoId: string, selected: boolean) => void;
}
export function DraftControls({
  group: g,
  photoById,
  onGroupEdit,
  onPrepare,
  onRecheckPrices,
  onToggleAnalysis,
}: Props) {
  const [busy, setBusy] = useState(false);
  const [options, setOptions] = useState<AccountOptions>();
  const [error, setError] = useState("");
  const latest = useRef(g);
  latest.current = g;
  const defaultsRequested = useRef(false);
  useEffect(() => {
    if (g.listing && !defaultsRequested.current) {
      defaultsRequested.current = true;
      void loadOptions();
    }
  }, [Boolean(g.listing)]);
  if (!g.listing) return null;
  const l = g.listing;
  // The server marks the price check stale whenever the listing changes.
  const edit = (patch: Partial<ListingResult>) => {
    const next = { ...l, ...patch };
    if (patch.item_specifics) {
      for (const [key, field] of [
        ["Brand", "brand"],
        ["Size", "size"],
        ["Material", "material"],
        ["Type", "item_type"],
      ] as const)
        if (key in patch.item_specifics)
          next[field] = patch.item_specifics[key];
      next.evidence = {};
      next.evidencePhotoIds = {};
      next.estimates = Object.fromEntries(
        Object.entries(l.estimates ?? {}).filter(
          ([k]) =>
            !(k in patch.item_specifics!) ||
            patch.item_specifics![k] === l.item_specifics?.[k],
        ),
      );
    }
    onGroupEdit(g.id, { listing: next });
  };
  const specifics = l.item_specifics ?? {};
  const lock = (field: string) => (
    <LockToggle group={g} field={field} onGroupEdit={onGroupEdit} />
  );
  // Men/Women only means something for clothing, shoes and accessories.
  const apparel =
    l.item_profile === "clothing" ||
    /^(womens|mens)_/.test(l.category ?? "") ||
    Boolean(specifics.Department);
  const pkg = l.package;
  const names = [
    ...new Set([
      ...(g.preparation?.aspects ?? [])
        .filter((a) => a.required || a.usage === "RECOMMENDED")
        .map((a) => a.name),
      ...Object.keys(specifics),
    ]),
  ];
  async function run(action: (id: string) => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action(g.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function loadOptions(refresh = false) {
    setBusy(true);
    setError("");
    try {
      const options = await loadAccountOptions(refresh);
      setOptions(options);
      const current = latest.current;
      const shipping = applyShippingDefaults(current.shipping ?? {}, options);
      if (JSON.stringify(shipping) !== JSON.stringify(current.shipping ?? {}))
        onGroupEdit(g.id, { shipping }, { auto: true });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const issues = clientIssues(g);
  return (
    <fieldset
      disabled={busy || g.postStatus === "posted" || g.postStatus === "posting"}
      className="draft-controls"
    >
      <legend>Review eBay details</legend>
      {apparel && (
      <label>
        Clothing department
        <select
          aria-label="Clothing department"
          value={
            l.category?.startsWith("womens_")
              ? "Women"
              : l.category?.startsWith("mens_")
                ? "Men"
                : ""
          }
          onChange={(e) => {
            const family = (l.category || "clothing").replace(
              /^(womens|mens)_/,
              "",
            );
            edit({
              category: e.target.value
                ? (e.target.value === "Women" ? "womens_" : "mens_") + family
                : "accessory",
              category_id: "",
              ebay_condition: "",
              item_specifics: { ...specifics, Department: e.target.value },
            });
          }}
        >
          <option value="">Not established / other</option>
          <option>Women</option>
          <option>Men</option>
        </select>
      </label>
      )}
      {!!g.preparation?.suggestions?.length && (
        <label>
          Suggested category
          <select
            value={l.category_id || ""}
            onChange={(e) =>
              edit({ category_id: e.target.value, ebay_condition: "" })
            }
          >
            {g.preparation.suggestions.map((c) => (
              <option key={c.id} value={c.id}>
                {c.path}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="lock-row">
      <label>
        Category ID{" "}
        <input
          aria-label="Category ID"
          value={l.category_id ?? ""}
          onChange={(e) =>
            edit({ category_id: e.target.value, ebay_condition: "" })
          }
        />
      </label>
      {lock("category")}
      </div>
      <button type="button" onClick={() => void run(onPrepare)}>
        {busy ? "Working…" : "Prepare category and specifics again"}
      </button>
      {g.preparation && <p>{g.preparation.categoryName}</p>}
      {(error || g.preparationError) && (
        <p role="alert">{error || g.preparationError}</p>
      )}
      {g.preparation && (
        <label>
          eBay condition{" "}
          <select
            aria-label="eBay condition"
            value={l.ebay_condition ?? ""}
            onChange={(e) =>
              edit({
                ebay_condition: e.target.value,
                condition:
                  e.target.value === "NEW_WITH_DEFECTS"
                    ? "NEW_WITH_DEFECTS"
                    : e.target.value.startsWith("NEW")
                      ? "NEW_WITH_TAGS"
                      : e.target.value === "FOR_PARTS_OR_NOT_WORKING"
                        ? "FOR_PARTS_OR_NOT_WORKING"
                        : "GOOD",
              })
            }
          >
            <option value="">Choose condition</option>
            {g.preparation.conditions.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="lock-row">
      <label>
        Condition / testing notes
        <textarea
          value={l.condition_notes ?? ""}
          onChange={(e) => edit({ condition_notes: e.target.value })}
        />
      </label>
      {lock("condition_notes")}
      </div>
      <details open>
        <summary>
          Editable item specifics — AI estimates are marked; check them before posting
        </summary>
        {names.map((name) => {
          const meta = g.preparation?.aspects.find((a) => a.name === name);
          const citedPhotos = evidencePhotoNumbers(l, name, g.photoIds);
          return (
            <div key={name} className="lock-row">
            <label className="specific-edit">
              {name}
              {citedPhotos.length
                ? ` (AI cites photo ${citedPhotos.join(", ")}; verify)`
                : ""}
              {l.estimates?.[name] ? (
                <span className="estimate-tag">
                  {" "}
                  AI estimate · {l.estimates[name]}% sure
                </span>
              ) : null}
              {meta?.required ? " *" : ""}
              {meta &&
              (meta.mode === "SELECTION_ONLY" ||
                isStandardSizeAspect(meta, g.preparation?.aspects ?? [])) &&
              meta.cardinality !== "MULTI" ? (
                <select
                  aria-label={name}
                  value={specifics[name] ?? ""}
                  onChange={(e) =>
                    edit({
                      item_specifics: { ...specifics, [name]: e.target.value },
                    })
                  }
                >
                  <option value="">Unknown — leave empty</option>
                  {specifics[name] && !meta.values.includes(specifics[name]) ? (
                    <option value={specifics[name]}>
                      {specifics[name]} — not accepted by eBay, pick the closest
                    </option>
                  ) : null}
                  {meta.values.map((v) => (
                    <option key={v}>{v}</option>
                  ))}
                </select>
              ) : (
                <input
                  aria-label={name}
                  value={specifics[name] ?? ""}
                  placeholder={
                    meta?.cardinality === "MULTI"
                      ? "Separate multiple values with |"
                      : "Unknown — leave empty"
                  }
                  onChange={(e) =>
                    edit({
                      item_specifics: { ...specifics, [name]: e.target.value },
                    })
                  }
                />
              )}
            </label>
            {/* Brand and Size are also listing fields: one lock for both. */}
            {lock(name === "Brand" ? "brand" : name === "Size" ? "size" : specificLock(name))}
            </div>
          );
        })}
        <button
          type="button"
          onClick={async () => {
            const name = await requestText("Specific name, such as Model");
            if (name?.trim())
              edit({ item_specifics: { ...specifics, [name.trim()]: "" } });
          }}
        >
          Add a specific
        </button>
      </details>
      <details>
        <summary>Photos and analysis evidence ({g.photoIds.length})</summary>
        <p>
          All item photos publish. Choose which photos the AI reads when it
          writes the listing; include labels and defects. Originals are kept on
          the server.
        </p>
        {g.photoIds.map((id, i) => {
          const p = photoById(id);
          return p ? (
            <div key={id}>
              <label>
                <input
                  type="checkbox"
                  checked={p.analysisSelected}
                  onChange={(e) => onToggleAnalysis(id, e.target.checked)}
                />
                Use photo {i + 1} for analysis
              </label>
              <img src={p.previewUrl} width={80} alt={`Item photo ${i + 1}`} />
              <a
                href={`/api/photos/${id}/original`}
                download={`${g.sku}-${i + 1}-original`}
              >
                Save original
              </a>
            </div>
          ) : null;
        })}
      </details>
      <details open>
        <summary>Shipping and returns</summary>
        <p className="note">
          USPS Ground Advantage · flat buyer charge · 2 business days handling.
          Usually $7.95 for tees, shirts, blouses, lightweight pants, sandals
          and light shoes without boxes; $9.95 for heavier shoes, sweaters,
          jackets and jeans. Select the existing eBay policy you want for this
          item.
        </p>
        <p className="note">
          The default policies and shipping origin set on the server are
          selected automatically when they match one on your eBay account
          (Settings lists any that don't). Change any selection for this item.
        </p>
        {options && options.returns.length === 0 && (
          <p className="note-error">
            No return policy was found. Check your eBay return policies, then
            reload policies here.
          </p>
        )}
        <button type="button" onClick={() => void loadOptions(true)}>
          Load my eBay policies and locations
        </button>
        {(
          [
            ["fulfillment", "fulfillmentPolicyId", "Shipping policy"],
            ["payment", "paymentPolicyId", "Payment policy"],
            ["returns", "returnPolicyId", "Return policy"],
            ["locations", "locationKey", "Shipping origin"],
          ] as const
        ).map(([kind, key, label]) => (
          <label key={key}>
            {label}
            <select
              aria-label={label}
              value={g.shipping?.[key] ?? ""}
              onChange={(e) =>
                onGroupEdit(g.id, {
                  shipping: { ...g.shipping, [key]: e.target.value },
                })
              }
            >
              <option value="">Select…</option>
              {!options && g.shipping?.[key] && (
                <option value={g.shipping[key]}>
                  {g.shipping[key]} (saved)
                </option>
              )}
              {options?.[kind].map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </select>
          </label>
        ))}
        <details open={Boolean(pkg)}>
          <summary>Package weight and dimensions (optional)</summary>
          <p className="note">
            Leave blank for your flat-fee shipping. No package measurements will
            be sent unless you enter them.
          </p>
          {pkg && (
            <p className="note">
              Printed on the box or label: “{pkg.quote}” →{" "}
              {[
                pkg.weightOz && `${pkg.weightOz} oz`,
                pkg.lengthIn && `${pkg.lengthIn} × ${pkg.widthIn} × ${pkg.heightIn} in`,
              ]
                .filter(Boolean)
                .join(", ")}
              . Empty fields below were filled from it; that is the product, so
              add your packing before posting.
            </p>
          )}
          {(
            [
              ["weightOz", "Packed weight (oz)"],
              ["lengthIn", "Length (in)"],
              ["widthIn", "Width (in)"],
              ["heightIn", "Height (in)"],
            ] as const
          ).map(([key, label]) => (
            <label key={key}>
              {label}
              <input
                aria-label={label}
                type="number"
                min="0.01"
                step="0.01"
                value={g.shipping?.[key] ?? ""}
                onChange={(e) =>
                  onGroupEdit(g.id, {
                    shipping: {
                      ...g.shipping,
                      [key]:
                        e.target.value === ""
                          ? undefined
                          : Number(e.target.value),
                    },
                  })
                }
              />
            </label>
          ))}
        </details>
        {!options?.locations.length && options && (
          <p>
            Create an inventory location with your real address in eBay before
            publishing.
          </p>
        )}
      </details>
      <button type="button" onClick={() => void run(onRecheckPrices)}>
        Re-check comparable asking prices
      </button>
      {g.compsStatus && g.compsStatus !== "ready" && (
        <p>
          Market research:{" "}
          {g.compsStatus === "loading" ? "checking on the server…" : g.compsStatus}.
          The AI price is an unverified estimate.
        </p>
      )}
      {g.comps?.sources && (
        <details>
          <summary>Inspect comparable sources · {g.comps.matchBasis}</summary>
          <p>
            Checked {g.comps.checkedAt}. Asking prices are not sold prices.
            Verify identity, condition and accessories.
          </p>
          {g.comps.sources.map((s) => (
            <p key={s.id}>
              <a href={s.url} target="_blank" rel="noreferrer">
                {s.title}
              </a>{" "}
              — ${s.price.toFixed(2)} +{" "}
              {s.shipping === undefined
                ? "unknown shipping"
                : `$${s.shipping.toFixed(2)} shipping`}
            </p>
          ))}
        </details>
      )}
      {!!g.soldComps?.sources.length && (
        <details>
          <summary>
            Inspect sold sources · {g.soldComps.sources.length} sale
            {g.soldComps.sources.length === 1 ? "" : "s"} in {g.soldComps.days} days
          </summary>
          <p>
            Checked {new Date(g.soldComps.checkedAt).toLocaleDateString()} for “{g.soldComps.query}”. A best
            offer shows the asking price (eBay hides the accepted amount), so
            those are left out of the median and range. Verify identity,
            condition and accessories.
          </p>
          {g.soldComps.sources.map((s) => (
            <p key={s.id}>
              {s.soldDate ?? "date unknown"} ·{" "}
              <a href={s.url} target="_blank" rel="noreferrer">
                {s.title}
              </a>{" "}
              — ${s.price.toFixed(2)} +{" "}
              {s.shipping === undefined
                ? "unknown shipping"
                : `$${s.shipping.toFixed(2)} shipping`}
              {s.bestOffer && " · best offer"}
              {s.auction && " · auction"}
            </p>
          ))}
        </details>
      )}
      {!!g.usage?.length && (
        <p>
          AI usage so far:{" "}
          {g.usage
            .reduce((n, u) => n + u.input + u.cacheRead + u.cacheWrite, 0)
            .toLocaleString()}{" "}
          input tokens ·{" "}
          {g.usage.reduce((n, u) => n + u.output, 0).toLocaleString()} output ·
          estimated $
          {g.usage.reduce((n, u) => n + (u.estimatedUsd ?? 0), 0).toFixed(4)}{" "}
          (recorded calls; bulk sorting separate).
        </p>
      )}
      {issues.length > 0 && (
        <ul aria-label="Review issues">
          {issues.map((i) => (
            <li key={i}>{i}</li>
          ))}
        </ul>
      )}
    </fieldset>
  );
}
