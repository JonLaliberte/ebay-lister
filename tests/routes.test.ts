import { describe, expect, it } from "vitest";
import { rootRedirectTarget } from "@/lib/routes";

describe("rootRedirectTarget", () => {
  it("sends the root to the listings", () => {
    expect(rootRedirectTarget({})).toBe("/listings");
  });

  it("sends eBay OAuth results to Settings with their message", () => {
    expect(rootRedirectTarget({ ebay: "connected" })).toBe("/settings?ebay=connected");
    expect(rootRedirectTarget({ ebay: "declined" })).toBe("/settings?ebay=declined");
    expect(rootRedirectTarget({ ebay: "error", msg: "State mismatch" })).toBe(
      "/settings?ebay=error&msg=State+mismatch",
    );
    expect(rootRedirectTarget({ ebay: ["error", "x"], msg: ["a", "b"] })).toBe("/settings?ebay=error&msg=a");
  });
});
