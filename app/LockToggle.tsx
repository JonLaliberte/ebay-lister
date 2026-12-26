"use client";
import type { ItemGroup } from "@/lib/types";
import type { ItemChanges } from "@/lib/server/items";
import { lockLabel } from "@/lib/listing-locks";

// Locks one listing field (lib/listing-locks.ts) so a rewrite keeps it.
export function LockToggle({
  group,
  field,
  onGroupEdit,
}: {
  group: ItemGroup;
  field: string;
  onGroupEdit: (id: string, changes: ItemChanges) => void;
}) {
  if ("stage" in group && group.stage === "posted") return null;
  const locked = group.lockedFields ?? [];
  const on = locked.includes(field);
  const label = lockLabel(field);
  return (
    <button
      type="button"
      className={`lock-toggle${on ? " on" : ""}`}
      aria-pressed={on}
      aria-label={`${on ? "Unlock" : "Lock"} ${label}`}
      title={
        on
          ? `${label} is locked: a rewrite keeps it and tells the AI. Click to unlock.`
          : `Lock ${label} so a rewrite keeps it`
      }
      onClick={() =>
        onGroupEdit(group.id, {
          lockedFields: on ? locked.filter((f) => f !== field) : [...locked, field],
        })
      }
    >
      {on ? "🔒" : "🔓"}
    </button>
  );
}
