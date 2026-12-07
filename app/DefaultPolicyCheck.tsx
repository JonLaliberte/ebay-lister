"use client";

import { useLister } from "@/app/(app)/lister-context";
import { defaultProblems } from "@/lib/shipping-defaults";

/**
 * Settings note: configured default policies or location (EBAY_DEFAULT_*)
 * that fill nothing, because no option on the eBay account matches them, or
 * several do. Shown only while eBay is connected and the options have loaded.
 */
export function DefaultPolicyCheck() {
  const { options } = useLister();
  if (!options) return null;
  const problems = defaultProblems(options);
  if (!problems.length) return null;
  return (
    <div className="note-error" role="status">
      <p>
        Some default policies are not filled in on listings, because they
        don&apos;t match your eBay account. Set them on the server
        (EBAY_DEFAULT_*) to one of the names listed, then reload.
      </p>
      <ul>
        {problems.map((p) => (
          <li key={p.key}>
            {p.label} &ldquo;{p.name}&rdquo;{" "}
            {p.problem === "none" ? "matches nothing" : "matches more than one"}.
            Your account has:{" "}
            {p.available.length
              ? p.available.map((n) => `“${n}”`).join(", ")
              : "none"}
            .
          </li>
        ))}
      </ul>
    </div>
  );
}
