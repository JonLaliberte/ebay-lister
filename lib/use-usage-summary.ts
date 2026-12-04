"use client";

import { useEffect, useState } from "react";
import type { UsageSummary } from "@/lib/types";

export const USAGE_POLL_MS = 60_000;

// GET /api/usage once a minute and whenever the window regains focus.
export function useUsageSummary(days = 30): {
  summary: UsageSummary | null;
  error: string | null;
} {
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      if (timer) clearTimeout(timer);
      try {
        const res = await fetch(`/api/usage?days=${days}`, { cache: "no-store" });
        if (!res.ok) throw new Error(`Usage unavailable (${res.status}).`);
        const data = (await res.json()) as UsageSummary;
        if (alive) {
          setSummary(data);
          setError(null);
        }
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : "Usage unavailable.");
      }
      if (alive) timer = setTimeout(() => void load(), USAGE_POLL_MS);
    };
    void load();
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [days]);
  return { summary, error };
}
