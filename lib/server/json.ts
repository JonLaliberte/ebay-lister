// JSON columns are longtext (see schema.ts). These two helpers are the only
// place rows are (de)serialized, so every column behaves the same way.

/** Serialize for a longtext column. undefined and null are stored as SQL NULL. */
export function toJson(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  return JSON.stringify(v);
}

/**
 * Parse a longtext column. SQL NULL, an empty string, a stored JSON null and
 * unparseable text all give `fallback`, so a damaged row reads as empty
 * instead of crashing the page that lists it.
 */
export function fromJson<T>(s: string | null | undefined, fallback: T): T {
  if (s === null || s === undefined || s === "") return fallback;
  try {
    const parsed = JSON.parse(s) as T | null;
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}
