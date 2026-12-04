import { describe, expect, it } from "vitest";
import { withDeadlockRetry } from "@/lib/server/tx";

// Drizzle wraps the driver's error; the MariaDB errno sits on `cause`.
function dbError(errno: number): Error {
  return Object.assign(new Error("Failed query: select … for update"), {
    cause: Object.assign(new Error(`errno ${errno}`), { errno }),
  });
}

async function failingTimes(times: number, errno: number) {
  let calls = 0;
  const result = await withDeadlockRetry(async () => {
    calls++;
    if (calls <= times) throw dbError(errno);
    return "ok";
  });
  return { result, calls };
}

describe("withDeadlockRetry", () => {
  it.each([
    [1213, "deadlock"],
    [1205, "lock wait timeout"],
    // MariaDB 11.6+ (innodb_snapshot_isolation=ON): "Record has changed since
    // last read in table …; try restarting transaction".
    [1020, "snapshot isolation conflict"],
  ])("runs the transaction again after errno %i (%s)", async (errno) => {
    expect(await failingTimes(2, errno)).toEqual({ result: "ok", calls: 3 });
  });

  it("does not retry other errors", async () => {
    await expect(failingTimes(1, 1062)).rejects.toThrow(/Failed query/);
  });
});
