"use client";

import type { ReactNode } from "react";
import { AppShell } from "./AppShell";
import { ListerProvider } from "./lister-context";

// One provider for every app screen, so polling and unsaved edits survive
// moving between them.
export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <ListerProvider>
      <AppShell>{children}</AppShell>
    </ListerProvider>
  );
}
