"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { STATUS_META, countByStatus, type ListingStatus } from "@/lib/listing-status";
import { useLister } from "./lister-context";
import { UsageCard } from "./UsageCard";

const SIDEBAR_STATUSES: ListingStatus[] = ["review", "attention", "ready", "writing", "posting", "posted"];

export function Sidebar() {
  const { items, ebayConnected } = useLister();
  const pathname = usePathname();
  const counts = countByStatus(items);
  const onNew = pathname === "/listings/new";
  const onListings = !onNew && (pathname === "/listings" || pathname.startsWith("/listings/"));
  // On phones the sidebar is a top bar; status, usage and eBay open from it.
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [pathname]);
  return (
    <aside className={`sidebar${open ? " open" : ""}`}>
      <Link href="/listings" className="brand">
        <span aria-hidden="true">🪄</span> Listing Writer
      </Link>
      <Link href="/listings/new" className="btn btn-primary new-listing" aria-current={onNew ? "page" : undefined}>
        + New listing
      </Link>
      <nav aria-label="Main" className="side-nav">
        <Link href="/listings" aria-current={onListings ? "page" : undefined}>
          Listings <span className="nav-count">{items.length}</span>
        </Link>
        <Link href="/import" aria-current={pathname === "/import" ? "page" : undefined}>Import</Link>
        <Link href="/settings" aria-current={pathname === "/settings" ? "page" : undefined}>
          Settings
        </Link>
      </nav>
      <button
        type="button"
        className="side-more"
        aria-expanded={open}
        aria-controls="side-extra"
        onClick={() => setOpen((o) => !o)}
      >
        {!ebayConnected && <span className="dot dot-warn" aria-label="eBay not connected" />}
        {open ? "Less" : "Status"} <span aria-hidden="true">{open ? "▴" : "▾"}</span>
      </button>
      <div id="side-extra" className="side-extra">
      <nav aria-label="Status" className="side-status">
        <h2 className="side-title">Status</h2>
        <ul>
          {SIDEBAR_STATUSES.map((s) => (
            <li key={s}>
              <Link href={`/listings?status=${s}`}>
                <span className={`dot dot-${STATUS_META[s].tone}`} aria-hidden="true" />
                {STATUS_META[s].label}
                <span className="nav-count">{counts[s]}</span>
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      <UsageCard />
      <section className="side-card" aria-label="eBay connection">
        <p className="side-ebay">
          <span className={`dot ${ebayConnected ? "dot-done" : "dot-warn"}`} aria-hidden="true" />
          {ebayConnected ? "eBay connected" : "eBay not connected"}
        </p>
        <Link href="/settings">{ebayConnected ? "Manage" : "Connect eBay"}</Link>
      </section>
      </div>
    </aside>
  );
}
