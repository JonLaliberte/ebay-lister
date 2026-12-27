"use client";
import { useState } from "react";
import { apiJson, apiPost } from "@/lib/api-client";
import type { Preview } from "@/lib/server/import-listings";
import { formatSku } from "@/lib/sku";
import { formatPrice } from "@/lib/format";
import { useLister } from "../lister-context";
import styles from "./page.module.css";

const endpoint = "/api/ebay/import";
export default function ImportPage() {
  const { refresh } = useLister();
  const [data, setData] = useState<Preview>();
  const [selected, select] = useState<string[]>([]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [finished, setFinished] = useState<string[]>([]);
  const rows = data?.rows ?? [];
  const chosen = rows.filter((r) => selected.includes(r.id));
  async function discard(id: string, jobId: string) {
    if (
      !window.confirm(
        "Discard only the local import for #" +
          id +
          "? This leaves eBay unchanged. If its SKU already changed, you will lose the ability to resume here.",
      )
    )
      return;
    setBusy("Discarding local import…");
    try {
      await apiJson(
        apiPost(endpoint, { discard: id, jobId }),
        "Could not discard import.",
      );
      select([]);
      setData(undefined);
      setError("");
      setFinished([]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not discard import.");
    } finally {
      setBusy("");
    }
  }
  async function run(readOnly = false) {
    let started = false;
    setError("");
    setFinished([]);
    try {
      if (readOnly) {
        setBusy("Reading active listings…");
        setData(
          await apiJson<Preview>(
            apiPost(endpoint, { preview: true }),
            "Could not load preview.",
          ),
        );
        return;
      }
      if (
        !window.confirm(
          "Change the SKU and convert " +
            chosen.length +
            " live listing(s) on eBay? Conversion cannot be undone here.",
        )
      )
        return;
      started = true;
      for (const [index, row] of chosen.entries()) {
        setBusy(
          "Importing " +
            (index + 1) +
            " of " +
            chosen.length +
            " · " +
            row.title,
        );
        const { sku, warnings } = await apiJson<{
          sku: string;
          warnings?: string[];
        }>(
          apiPost(endpoint, { listingId: row.id, confirm: true }),
          "Could not confirm import.",
        );
        setFinished((prev) => [...prev, row.title + " · " + sku]);
        if (warnings?.length) {
          setError(warnings.join(" "));
          break;
        }
      }
    } catch (e) {
      setError(
        (e instanceof Error ? e.message : "Import interrupted.") +
          " Refresh the preview to continue.",
      );
    } finally {
      if (started) {
        setData(undefined);
        select([]);
        void refresh();
      }

      setBusy("");
    }
  }
  let next = data?.next ?? 1;
  return (
    <div className="page">
      <header className="page-head">
        <h1>Import from eBay</h1>
      </header>
      <p>
        Preview active listings marked Personal and resume unfinished imports.
        Preview makes no changes on eBay.
      </p>
      <button
        className="btn"
        disabled={!!busy}
        onClick={() => {
          select([]);
          void run(true);
        }}
      >
        {data ? "Refresh preview" : "Preview listings"}
      </button>
      {error && <p role="alert">{error}</p>}
      <div role="status">
        {busy}
        {finished.map((s) => (
          <p key={s}>Imported {s}</p>
        ))}
      </div>
      {data &&
        (!rows.length ? (
          <p>No active Personal listings found.</p>
        ) : (
          <>
            <p>
              {data.trial &&
                "Complete one trial listing before selecting more. "}
              Import changes the SKU and converts the listing to eBay Inventory.
              Conversion may be permanent. Buyer requirements and paid extras
              may become uneditable.
            </p>
            <p>
              Proposed SKUs follow the order shown and may change if another
              item is created.
            </p>
            <div className={styles.list}>
              {rows.map((row) => {
                const checked = selected.includes(row.id);
                const sku =
                  row.sku ??
                  (!row.reason && (checked || !chosen.length)
                    ? formatSku(next++)
                    : null);
                return (
                  <div key={row.id}>
                    <label className={styles.row}>
                      <input
                        type="checkbox"
                        disabled={
                          !!busy ||
                          !!row.reason ||
                          (data.trial && chosen.length > 0 && !checked)
                        }
                        checked={checked}
                        onChange={() =>
                          select(
                            checked
                              ? selected.filter((id) => id !== row.id)
                              : [...selected, row.id],
                          )
                        }
                      />
                      <span>
                        <strong>{row.title}</strong>
                        <br />#{row.id}
                        <br />
                        {row.price && Number.isFinite(Number(row.price))
                          ? row.currency && row.currency !== "USD"
                            ? row.currency + " " + row.price
                            : formatPrice(Number(row.price))
                          : "Price unavailable"}
                        {" · Original SKU "}
                        <code style={{ whiteSpace: "pre-wrap" }}>
                          {row.originalSku}
                        </code>
                      </span>
                      <span>
                        {row.notice && (
                          <>
                            {row.notice}
                            <br />
                          </>
                        )}
                        {row.reason ||
                          (row.resume ? "Select to retry · " : "") +
                            (sku ?? "Select to assign SKU")}
                      </span>
                    </label>
                    {row.jobId && (
                      <button
                        className="btn"
                        disabled={!!busy}
                        onClick={() => void discard(row.id, row.jobId!)}
                      >
                        Discard local import #{row.id}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
            <button
              className="btn btn-primary"
              disabled={!!busy || !chosen.length}
              onClick={() => void run()}
            >
              Import selected ({chosen.length})
            </button>
          </>
        ))}
    </div>
  );
}
