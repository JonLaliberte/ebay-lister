"use client";

import { useEffect, useRef, useState } from "react";
import type { ItemActions } from "@/app/item-actions";
import { loadAccountOptions } from "@/lib/account-options-client";
import type { AccountOptions } from "@/lib/ebay/publish";
import { applyShippingDefaults, onDefaultPolicies } from "@/lib/shipping-defaults";
import type { ItemView } from "@/lib/types";

const POLICY_FIELDS = [
  ["fulfillment", "fulfillmentPolicyId", "Shipping policy"],
  ["payment", "paymentPolicyId", "Payment policy"],
  ["returns", "returnPolicyId", "Return policy"],
  ["locations", "locationKey", "Shipping origin"],
] as const;

const PACKAGE_FIELDS = [
  ["weightOz", "Packed weight (oz)"],
  ["lengthIn", "Length (in)"],
  ["widthIn", "Width (in)"],
  ["heightIn", "Height (in)"],
] as const;

// Policies and ship-from location, almost always the server's defaults: one
// line then, the selects on Change or whenever the listing isn't on them.
export function PoliciesPanel({
  item,
  actions,
  locked = false,
}: {
  item: ItemView;
  actions: ItemActions;
  // Posted or posting: the policies can be looked at, not changed.
  locked?: boolean;
}) {
  const { onGroupEdit } = actions;
  const [busy, setBusy] = useState(false);
  const [options, setOptions] = useState<AccountOptions>();
  const [error, setError] = useState("");
  const [opened, setOpened] = useState(false);
  const latest = useRef(item);
  latest.current = item;

  async function loadOptions(refresh = false) {
    setBusy(true);
    setError("");
    try {
      const loaded = await loadAccountOptions(refresh);
      setOptions(loaded);
      const current = latest.current;
      if (current.stage === "posted") return;
      const shipping = applyShippingDefaults(current.shipping ?? {}, loaded);
      if (JSON.stringify(shipping) !== JSON.stringify(current.shipping ?? {}))
        onGroupEdit(current.id, { shipping }, { auto: true });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  // Fill the defaults once the listing is written.
  const defaultsRequested = useRef(false);
  useEffect(() => {
    if (item.listing && !defaultsRequested.current) {
      defaultsRequested.current = true;
      void loadOptions();
    }
  }, [Boolean(item.listing)]);

  if (!item.listing) return null;
  const shipping = item.shipping ?? {};
  const pkg = item.listing.package;
  const onDefaults = options ? onDefaultPolicies(shipping, options) : false;
  const open = opened || Boolean(error) || (options !== undefined && !onDefaults);
  const pkgText = [
    shipping.weightOz && `${shipping.weightOz} oz`,
    shipping.lengthIn && `${shipping.lengthIn} × ${shipping.widthIn} × ${shipping.heightIn} in`,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <section className={`card policies o-policies${open ? " open" : ""}`} aria-label="Policies">
      <div className="policies-line">
        <p>
          <b>Policies:</b>{" "}
          {!options && !error
            ? "checking your eBay policies…"
            : onDefaults
              ? <>defaults <span className="muted">(shipping, payment, returns, ship-from)</span></>
              : "not all on your defaults"}
          {pkgText && <span className="muted"> · package {pkgText}</span>}
        </p>
        {!open ? (
          <button type="button" className="link-button" onClick={() => setOpened(true)}>Change</button>
        ) : onDefaults ? (
          <button type="button" className="link-button" onClick={() => setOpened(false)}>Hide</button>
        ) : null}
      </div>
      {open && (
        <fieldset className="policies-body" disabled={busy || locked}>
          {error && <p className="note note-error" role="alert">{error}</p>}
          {options && options.returns.length === 0 && (
            <p className="note note-error">
              No return policy was found. Check your eBay return policies, then reload policies here.
            </p>
          )}
          {options && !options.locations.length && (
            <p className="note note-error">
              Create an inventory location with your real address in eBay before publishing.
            </p>
          )}
          {POLICY_FIELDS.map(([kind, key, label]) => (
            <label key={key} className="policy-row">
              <span className="k">{label}</span>
              <select
                aria-label={label}
                value={shipping[key] ?? ""}
                onChange={(e) => onGroupEdit(item.id, { shipping: { ...item.shipping, [key]: e.target.value } })}
              >
                <option value="">Select…</option>
                {shipping[key] && !options?.[kind].some((o) => o.id === shipping[key]) && <option value={shipping[key]}>{shipping[key]} (saved)</option>}
                {options?.[kind].map((o) => (
                  <option key={o.id} value={o.id}>{o.name}</option>
                ))}
              </select>
            </label>
          ))}
          <details open={Boolean(pkg) || Boolean(pkgText)}>
            <summary>Package weight and dimensions (optional)</summary>
            <p className="help">
              Leave blank for your flat-fee shipping. No package measurements are sent unless you enter them.
            </p>
            {pkg && (
              <p className="help">
                Printed on the box or label: “{pkg.quote}” →{" "}
                {[pkg.weightOz && `${pkg.weightOz} oz`, pkg.lengthIn && `${pkg.lengthIn} × ${pkg.widthIn} × ${pkg.heightIn} in`]
                  .filter(Boolean)
                  .join(", ")}
                . Empty fields below were filled from it; that is the product, so add your packing before posting.
              </p>
            )}
            <div className="package-grid">
              {PACKAGE_FIELDS.map(([key, label]) => (
                <label key={key} className="field">
                  <span className="k">{label}</span>
                  <input
                    aria-label={label}
                    type="number"
                    min="0.01"
                    step="0.01"
                    value={shipping[key] ?? ""}
                    onChange={(e) =>
                      onGroupEdit(item.id, {
                        shipping: {
                          ...item.shipping,
                          [key]: e.target.value === "" ? undefined : Number(e.target.value),
                        },
                      })
                    }
                  />
                </label>
              ))}
            </div>
          </details>
          <p className="help">
            The default policies and ship-from location set on the server are selected when they match one on
            your eBay account (Settings lists any that don&rsquo;t).{" "}
            <button type="button" className="link-button" onClick={() => void loadOptions(true)}>
              {busy ? "Loading…" : "Reload my eBay policies"}
            </button>
          </p>
        </fieldset>
      )}
    </section>
  );
}
