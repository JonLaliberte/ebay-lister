// InnoDB can pick a transaction as a deadlock victim (errno 1213) or give up
// waiting for a row lock (1205) when several transactions touch the same rows
// at once — 50 SKU allocations, or two enqueues for one item. MariaDB 11.6+
// (innodb_snapshot_isolation=ON) also refuses a locking read of a row another
// transaction changed since this one's snapshot (1020, ER_CHECKREAD: "Record
// has changed since last read … try restarting transaction") — e.g. three
// write_item jobs queuing their prepare_item at once. All of these roll the
// transaction back completely, so running it again is safe.
const RETRYABLE_ERRNO = new Set([1020, 1205, 1213]);

function errno(e: unknown): number | undefined {
  const own = (e as { errno?: unknown } | null)?.errno;
  if (typeof own === "number") return own;
  const cause = (e as { cause?: { errno?: unknown } } | null)?.cause?.errno;
  return typeof cause === "number" ? cause : undefined;
}

export async function withDeadlockRetry<T>(fn: () => Promise<T>, tries = 5): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const code = errno(e);
      if (attempt >= tries || code === undefined || !RETRYABLE_ERRNO.has(code)) throw e;
      await new Promise((r) => setTimeout(r, 10 * attempt + Math.random() * 20));
    }
  }
}
