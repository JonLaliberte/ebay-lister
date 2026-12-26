"use client";

import { useState, type ReactNode } from "react";
import type { ItemActions } from "@/app/item-actions";
import { LockToggle } from "@/app/LockToggle";
import { SIZE_REQUIRED_CATEGORIES } from "@/lib/categories";
import {
  USED_GRADES,
  ebayConditionPatch,
  gradeValue,
  labelConditions,
  showsGrade,
} from "@/lib/condition-grade";
import { isStandardSizeAspect } from "@/lib/ebay/aspects";
import type { AspectMeta } from "@/lib/ebay/taxonomy";
import { CONDITIONS } from "@/lib/format";
import { specificLock } from "@/lib/listing-locks";
import { evidencePhotoNumbers } from "@/lib/photo-evidence";
import { requestText } from "@/lib/text-dialog";
import type { ItemView, ListingResult } from "@/lib/types";

// Specifics with their own field at the top of the card, kept out of the grid.
const OWN_FIELDS = new Set(["Brand", "Model"]);

// Condition, brand, model, size, condition notes, category and item specifics.
export function ItemDetails({ item, actions }: { item: ItemView; actions: ItemActions }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [changingCategory, setChangingCategory] = useState(false);
  const l = item.listing;
  if (!l) return null;
  const { onEdit, onGroupEdit, onBlurSave } = actions;
  const posted = item.stage === "posted";
  const prep = item.preparation;
  const specifics = l.item_specifics ?? {};
  const lock = (field: string) => <LockToggle group={item} field={field} onGroupEdit={onGroupEdit} />;

  // The server marks the price check stale whenever the listing changes.
  const edit = (patch: Partial<ListingResult>) => onGroupEdit(item.id, { listing: { ...l, ...patch } });
  // A changed specific is the seller's: its AI evidence and estimate go.
  const editSpecifics = (next: Record<string, string>) => {
    const patch: Partial<ListingResult> = { item_specifics: next };
    for (const [key, field] of [
      ["Brand", "brand"],
      ["Size", "size"],
      ["Material", "material"],
      ["Type", "item_type"],
    ] as const)
      if (key in next) patch[field] = next[key];
    patch.evidence = {};
    patch.evidencePhotoIds = {};
    patch.estimates = Object.fromEntries(
      Object.entries(l.estimates ?? {}).filter(([k]) => next[k] === specifics[k]),
    );
    edit(patch);
  };
  // Brand is also the Brand specific; a typed brand is the seller's, not the AI's.
  const editBrand = (brand: string) => {
    const next = { ...specifics };
    if (brand.trim()) next.Brand = brand;
    else delete next.Brand;
    const { Brand: _e, ...evidence } = l.evidence ?? {};
    const { Brand: _p, ...evidencePhotoIds } = l.evidencePhotoIds ?? {};
    const { Brand: _s, ...estimates } = l.estimates ?? {};
    onEdit(item.id, { brand, item_specifics: next, evidence, evidencePhotoIds, estimates });
  };

  // Size stands in for the Size specific, which the grid then leaves out;
  // keep that specific in step when there is one.
  const editSize = (size: string) =>
    onEdit(item.id, "Size" in specifics ? { size, item_specifics: { ...specifics, Size: size } } : { size });

  async function run(action: (id: string) => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action(item.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  // eBay's size standardization blocks apparel/footwear listings that are
  // missing a Size, so flag those for the seller before they post.
  const sizeRequired = !posted && SIZE_REQUIRED_CATEGORIES.has(l.category ?? "");
  const sizeMissing = sizeRequired && !(l.size ?? "").trim();
  // On live listings edit size only in the specifics grid, by its exact
  // category name (e.g. US Shoe Size), never via the writer's generic size.
  const showSize = !posted && (sizeRequired || Boolean(l.size));
  // Men/Women only means something for clothing, shoes and accessories.
  const apparel =
    l.item_profile === "clothing" || /^(womens|mens)_/.test(l.category ?? "") || Boolean(specifics.Department);

  // Brand and Size use eBay's value list too when eBay accepts only those.
  const aspectValues = (name: string) =>
    allowedValues(prep?.aspects?.find((a) => a.name === name), prep?.aspects);
  const brandValues = aspectValues("Brand");
  const sizeValues = aspectValues("Size");
  const conditions = labelConditions(prep?.conditions ?? []);
  const grade = prep ? showsGrade(l.ebay_condition, conditions) : false;
  const names = [
    ...new Set([
      ...(prep?.aspects ?? []).filter((a) => a.required || a.usage === "RECOMMENDED").map((a) => a.name),
      ...Object.keys(specifics),
    ]),
  ].filter((n) => !OWN_FIELDS.has(n) && !(showSize && n === "Size"));
  const categoryOpen = changingCategory || !prep || Boolean(error || item.preparationError);

  return (
    <section className="card item-details o-details" aria-labelledby={`details-${item.id}`}>
      <h2 id={`details-${item.id}`} className="card-title">Item details</h2>
      <div className="details-top">
        <div className="field">
          <div className="field-head">
            <label className="k" htmlFor={`cond-${item.id}`}>Condition</label>
            {lock("condition")}
          </div>
          <div className="condition-row">
            {prep ? (
              <select
                id={`cond-${item.id}`}
                value={l.ebay_condition ?? ""}
                onChange={(e) => edit(ebayConditionPatch(e.target.value, l, conditions))}
              >
                <option value="">Choose condition</option>
                {conditions.map((c) => (
                  <option key={c.value} value={c.value}>{c.label}</option>
                ))}
              </select>
            ) : (
              <select
                id={`cond-${item.id}`}
                value={l.condition ?? "EXCELLENT"}
                onChange={(e) => onEdit(item.id, { condition: e.target.value, ebay_condition: "" })}
              >
                {/* Keep an unexpected model value selectable rather than losing it. */}
                {l.condition && !CONDITIONS.some((c) => c.value === l.condition) && (
                  <option value={l.condition}>{l.condition.replace(/_/g, " ")}</option>
                )}
                {CONDITIONS.map((c) => (
                  <option key={c.value} value={c.value}>{c.label}</option>
                ))}
              </select>
            )}
            {!posted && grade && (
              <label
                className="grade-field"
                title="eBay has one used condition here; the grade tells the AI and the price check how worn it is."
              >
                <span className="k">Grade</span>
                <select
                  aria-label="Grade"
                  value={gradeValue(l.condition)}
                  onChange={(e) => onEdit(item.id, { condition: e.target.value })}
                >
                  {USED_GRADES.map((g) => (
                    <option key={g.value} value={g.value}>{g.label}</option>
                  ))}
                </select>
              </label>
            )}
          </div>
          {prep && <span className="help">eBay&rsquo;s conditions for {prep.categoryName}</span>}
        </div>
        <div className="field">
          <div className="field-head">
            <label className="k" htmlFor={`brand-${item.id}`}>Brand</label>
            {lock("brand")}
          </div>
          {brandValues ? (
            <AllowedSelect
              id={`brand-${item.id}`}
              label="Brand"
              value={l.brand ?? ""}
              values={brandValues}
              onChange={editBrand}
            />
          ) : (
            <input
              id={`brand-${item.id}`}
              type="text"
              value={l.brand ?? ""}
              placeholder="Unbranded / unknown"
              onChange={(e) => editBrand(e.target.value)}
              onBlur={() => onBlurSave(item.id)}
            />
          )}
        </div>
        <SpecificField item={item} name="Model" meta={prep?.aspects} onChange={editSpecifics} lock={lock} />
        {showSize && (
          <div className={`field${sizeMissing ? " needs-attention" : ""}`}>
            <div className="field-head">
              <label className="k" htmlFor={`size-${item.id}`}>Size</label>
              {lock("size")}
            </div>
            {sizeValues ? (
              <AllowedSelect
                id={`size-${item.id}`}
                label="Size"
                value={l.size ?? ""}
                values={sizeValues}
                onChange={editSize}
              />
            ) : (
              <input
                id={`size-${item.id}`}
                type="text"
                value={l.size ?? ""}
                placeholder={sizeRequired ? "e.g. M, 32x34, 10.5" : "—"}
                onChange={(e) => editSize(e.target.value)}
              />
            )}
          </div>
        )}
      </div>
      {sizeMissing && (
        <p className="size-warning" role="alert">
          ⚠️ No size found on the tag. eBay blocks apparel listings without a
          standard size — check the photos or measure the item, then fill in
          Size above before posting.
        </p>
      )}

      <div className="field">
        <div className="field-head">
          <label className="k" htmlFor={`notes-${item.id}`}>Condition / testing notes</label>
          {lock("condition_notes")}
        </div>
        <textarea
          id={`notes-${item.id}`}
          rows={2}
          value={l.condition_notes ?? ""}
          onChange={(e) => edit({ condition_notes: e.target.value })}
        />
      </div>

      {!posted && apparel && (
        <label className="field">
          <span className="k">Clothing department</span>
          <select
            aria-label="Clothing department"
            value={l.category?.startsWith("womens_") ? "Women" : l.category?.startsWith("mens_") ? "Men" : ""}
            onChange={(e) => {
              const family = (l.category || "clothing").replace(/^(womens|mens)_/, "");
              edit({
                category: e.target.value ? (e.target.value === "Women" ? "womens_" : "mens_") + family : "accessory",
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

      <div className="category-line">
        <span>
          Category: <b>{prep?.categoryName ?? "not prepared yet"}</b>
          {l.category_id ? <span className="muted"> ({l.category_id})</span> : null}
        </span>
        {!posted && <span className="inline-actions">
          {!categoryOpen && (
            <button type="button" className="link-button" onClick={() => setChangingCategory(true)}>
              Change
            </button>
          )}
          <button type="button" className="link-button" disabled={busy} onClick={() => void run(actions.onPrepare)}>
            {busy ? "Working…" : "Prepare category and specifics again"}
          </button>
        </span>}
      </div>
      {!posted && categoryOpen && (
        <div className="category-edit">
          {!!prep?.suggestions?.length && (
            <label className="field">
              <span className="k">Suggested category</span>
              <select
                value={l.category_id || ""}
                onChange={(e) => edit({ category_id: e.target.value, ebay_condition: "" })}
              >
                {prep.suggestions.map((c) => (
                  <option key={c.id} value={c.id}>{c.path}</option>
                ))}
              </select>
            </label>
          )}
          <div className="field">
            <div className="field-head">
              <label className="k" htmlFor={`catid-${item.id}`}>Category ID</label>
              {lock("category")}
            </div>
            <input
              id={`catid-${item.id}`}
              type="text"
              aria-label="Category ID"
              value={l.category_id ?? ""}
              onChange={(e) => edit({ category_id: e.target.value, ebay_condition: "" })}
            />
          </div>
        </div>
      )}
      {(error || item.preparationError) && (
        <p className="note note-error" role="alert">{error || item.preparationError}</p>
      )}

      <div className="specifics">
        <div className="specifics-head">
          <h3>Item specifics</h3>
          <span className="help"><i className="estimate-swatch" aria-hidden="true" />AI estimate: check it</span>
        </div>
        <div className="specifics-grid">
          {names.map((name) => (
            <SpecificField
              key={name}
              item={item}
              name={name}
              meta={prep?.aspects}
              onChange={editSpecifics}
              lock={lock}
            />
          ))}
          <div className="specific-add">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={async () => {
                const name = await requestText("Specific name, such as Model");
                if (name?.trim()) editSpecifics({ ...specifics, [name.trim()]: "" });
              }}
            >
              + Add a specific
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}

// eBay's accepted values for an aspect, when it accepts only those (one
// value each): the field is then a select.
function allowedValues(meta: AspectMeta | undefined, aspects: AspectMeta[] | undefined): string[] | null {
  return meta &&
    (meta.mode === "SELECTION_ONLY" || isStandardSizeAspect(meta, aspects ?? [])) &&
    meta.cardinality !== "MULTI"
    ? meta.values
    : null;
}

function AllowedSelect({
  id,
  label,
  value,
  values,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  values: string[];
  onChange: (value: string) => void;
}) {
  return (
    <select id={id} aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">Unknown — leave empty</option>
      {value && !values.includes(value) ? (
        <option value={value}>{value} — not accepted by eBay, pick the closest</option>
      ) : null}
      {values.map((v) => (
        <option key={v}>{v}</option>
      ))}
    </select>
  );
}

// One item specific: a select when eBay only accepts its listed values.
function SpecificField({
  item,
  name,
  meta: aspects,
  onChange,
  lock,
}: {
  item: ItemView;
  name: string;
  meta?: AspectMeta[];
  onChange: (next: Record<string, string>) => void;
  lock: (field: string) => ReactNode;
}) {
  const l = item.listing!;
  const specifics = l.item_specifics ?? {};
  const meta = aspects?.find((a) => a.name === name);
  const value = specifics[name] ?? "";
  const estimate = l.estimates?.[name];
  const cited = evidencePhotoNumbers(l, name, item.photoIds);
  const id = `spec-${item.id}-${name.replace(/\W+/g, "-")}`;
  const set = (v: string) => onChange({ ...specifics, [name]: v });
  const allowed = allowedValues(meta, aspects);
  const locked = (item.lockedFields ?? []).includes(specificLock(name));
  return (
    <div className={`field specific${estimate ? " estimate" : ""}${locked ? " locked" : ""}`}>
      <div className="field-head">
        <label htmlFor={id}>
          {name}
          {meta?.required ? " *" : ""}
          {estimate ? <span className="estimate-tag"> AI estimate · {estimate}% sure</span> : null}
          {cited.length ? (
            <span className="cite-tag"> · photo {cited.join(", ")}</span>
          ) : null}
        </label>
        {lock(specificLock(name))}
      </div>
      {allowed ? (
        <AllowedSelect id={id} label={name} value={value} values={allowed} onChange={set} />
      ) : (
        <input
          id={id}
          type="text"
          aria-label={name}
          value={value}
          placeholder={meta?.cardinality === "MULTI" ? "Separate multiple values with |" : "Unknown — leave empty"}
          onChange={(e) => set(e.target.value)}
        />
      )}
    </div>
  );
}
