"use client";

import { useState } from "react";
import { labelConditions } from "@/lib/condition-grade";
import { listingEditable } from "@/lib/item-filters";
import type { ItemView } from "@/lib/types";
import { useLister } from "../lister-context";

// Shipping policy and condition for several written listings at once.
export function BulkEdits({ items }: { items: ItemView[] }) {
  const { options, actions } = useLister();
  const [shipping, setShipping] = useState("");
  const [condition, setCondition] = useState("");
  const [notice, setNotice] = useState("");
  const editable = items.filter(listingEditable);
  if (!editable.length) return null;
  const conditions = labelConditions([
    ...new Map(
      editable.flatMap((i) => i.preparation?.conditions ?? []).map((c) => [c.value, c]),
    ).values(),
  ]);
  return (
    <details className="bulk-edits">
      <summary>Edit {editable.length} written</summary>
      <div className="bulk-edits-body">
        <label>
          Shipping{" "}
          <select
            aria-label="Shipping for selected"
            value={shipping}
            disabled={!options}
            onChange={(e) => setShipping(e.target.value)}
          >
            <option value="">Choose policy</option>
            {options?.fulfillment.map((o) => (
              <option key={o.id} value={o.id}>{o.name}</option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="btn btn-ghost"
          disabled={!shipping}
          onClick={() => {
            for (const i of editable)
              actions.onGroupEdit(i.id, { shipping: { ...i.shipping, fulfillmentPolicyId: shipping } });
            setNotice(`Shipping updated for ${editable.length} listing${editable.length === 1 ? "" : "s"}.`);
          }}
        >
          Apply shipping
        </button>
        <label>
          Condition{" "}
          <select
            aria-label="Condition for selected"
            value={condition}
            onChange={(e) => setCondition(e.target.value)}
          >
            <option value="">Choose condition</option>
            {conditions.map((c) => (
              <option key={c.value} value={c.value}>{c.label}</option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="btn btn-ghost"
          disabled={!condition}
          onClick={() => {
            let n = 0;
            for (const i of editable)
              if (i.preparation?.conditions.some((c) => c.value === condition)) {
                actions.onEdit(i.id, { ebay_condition: condition });
                n++;
              }
            const skipped = editable.length - n;
            setNotice(
              `Condition updated for ${n} listing${n === 1 ? "" : "s"}.${
                skipped
                  ? ` ${skipped} skipped because ${skipped === 1 ? "its category does" : "their categories do"} not offer it.`
                  : ""
              }`,
            );
          }}
        >
          Apply condition
        </button>
        {notice && <p aria-live="polite">{notice}</p>}
      </div>
    </details>
  );
}
