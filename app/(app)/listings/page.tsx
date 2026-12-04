"use client";

import { Suspense } from "react";
import { ListingsIndex } from "./ListingsIndex";

// useSearchParams needs a Suspense boundary above it.
export default function ListingsPage() {
  return (
    <Suspense fallback={<p role="status">Loading…</p>}>
      <ListingsIndex />
    </Suspense>
  );
}
