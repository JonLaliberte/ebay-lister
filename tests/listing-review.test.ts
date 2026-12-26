import { describe, expect, it } from "vitest";
import { parseReview } from "@/lib/services/listing-review";

const problem = {
  field: "Size",
  problem: "Label shows M, listing says L.",
  fix: "Change to M.",
  level: "must fix",
};

describe("listing review", () => {
  it("approves only an explicit empty problems list", () => {
    expect(parseReview('{"problems":[]}')).toEqual([]);
    for (const invalid of [
      "",
      "approved",
      "{}",
      '{"problems":null}',
      '{"problems":[],"title":"edit"}',
    ])
      expect(() => parseReview(invalid)).toThrow();
  });

  it("preserves both levels and rejects incomplete or unrecognized issues", () => {
    const problems = [problem, { ...problem, level: "worth checking" }];
    expect(parseReview(JSON.stringify({ problems }))).toEqual(problems);
    for (const change of [
      { level: "low" },
      { field: " " },
      { fix: undefined },
      { problem: "" },
    ])
      expect(() =>
        parseReview(JSON.stringify({ problems: [{ ...problem, ...change }] })),
      ).toThrow();
  });
});
