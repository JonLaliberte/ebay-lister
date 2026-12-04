import { describe, expect, it } from "vitest";
import { conditionLabel, formatPrice, formatTokens, formatUsd } from "@/lib/format";

describe("format", () => {
  it("formats dollars, showing tiny amounts as under a cent", () => {
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(0.004)).toBe("<$0.01");
    expect(formatUsd(4.371)).toBe("$4.37");
  });

  it("formats token counts compactly", () => {
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(1500)).toBe("1.5K");
    expect(formatTokens(18_540)).toBe("18.5K");
    expect(formatTokens(250_000)).toBe("250K");
    expect(formatTokens(1_280_000)).toBe("1.28M");
    expect(formatTokens(2_000_000)).toBe("2M");
  });

  it("formats prices and conditions", () => {
    expect(formatPrice(null)).toBe("—");
    expect(formatPrice(24.5)).toBe("$24.50");
    expect(conditionLabel("VERY_GOOD")).toBe("Pre-owned · Very good");
    expect(conditionLabel("LIKE_NEW")).toBe("LIKE NEW");
    expect(conditionLabel(undefined)).toBe("—");
  });
});
