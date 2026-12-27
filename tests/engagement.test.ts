import { afterEach, expect, it, vi } from "vitest";
import { engagement, engagementResponse } from "@/lib/ebay/engagement";
import { buildAuthorizeUrl, refreshAccessToken } from "@/lib/ebay/oauth";

vi.mock("@/lib/ebay/session", () => ({
  tokenForConnection: async () => "access",
}));

const posted = new Map([
  ["123", "Personal-0001"],
  ["456", "Personal-0002"],
]);
const active = () =>
  new Response(`<GetMyeBaySellingResponse><Ack>Success</Ack>
  <ActiveList><ItemArray>
    <Item><ItemID>123</ItemID><SKU>Personal-0001</SKU><WatchCount>3</WatchCount></Item>
    <Item><ItemID>456</ItemID><SKU>Personal-0002</SKU></Item>
    <Item><ItemID>789</ItemID><SKU>Store</SKU></Item>
  </ItemArray><PaginationResult><TotalNumberOfPages>1</TotalNumberOfPages></PaginationResult>
  </ActiveList></GetMyeBaySellingResponse>`);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

it("requests Analytics at consent and preserves the original scopes at refresh", async () => {
  for (const name of ["EBAY_CLIENT_ID", "EBAY_CLIENT_SECRET", "EBAY_RU_NAME"])
    vi.stubEnv(name, "x");
  const fetch = vi
    .fn()
    .mockResolvedValue(Response.json({ access_token: "token" }));
  vi.stubGlobal("fetch", fetch);
  expect(
    new URL(buildAuthorizeUrl("state")).searchParams.get("scope"),
  ).toContain("/sell.analytics.readonly");
  await refreshAccessToken("old");
  expect(new URLSearchParams(fetch.mock.calls[0][1].body).has("scope")).toBe(
    false,
  );
});

it("shares one watcher read on old grants, omits store listings and skips Analytics", async () => {
  const fetch = vi.fn().mockImplementation(active);
  vi.stubGlobal("fetch", fetch);
  const conn = { refreshToken: "old", refreshExpiresAt: Infinity };
  const [data] = await Promise.all([
    engagement(conn, posted),
    engagement(conn, posted),
  ]);
  expect(data).toEqual({
    reconnect: true,
    listings: { 123: { watchers: 3 }, 456: { watchers: 0 } },
  });
  await engagement(conn, posted);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("refreshes on new posted pairs and gives open tabs the remaining cache lifetime", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockImplementation(active);
  vi.stubGlobal("fetch", fetch);
  const conn = { refreshToken: "batch", refreshExpiresAt: Infinity };
  await engagement(conn, new Map([["123", "Personal-0001"]]));
  expect((await engagement(conn, posted)).listings["456"]).toEqual({
    watchers: 0,
  });
  vi.advanceTimersByTime(3600000);
  expect((await engagementResponse(conn, posted)).refreshIn).toBe(5 * 3600000);
  expect(fetch).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(5 * 3600000);
  await engagement(conn, posted);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("batches views for 30 completed Pacific days, ignoring inapplicable metrics", async () => {
  vi.useFakeTimers().setSystemTime(new Date("2026-04-01T02:00:00Z"));
  const fetch = vi
    .fn()
    .mockImplementationOnce(active)
    .mockResolvedValueOnce(
      Response.json({
        records: [
          {
            dimensionValues: [{ value: "456" }],
            metricValues: [{ applicable: false, value: 0 }],
          },
          {
            dimensionValues: [{ value: "123" }],
            metricValues: [{ applicable: true, value: 14 }],
          },
        ],
      }),
    );
  vi.stubGlobal("fetch", fetch);
  const data = await engagement(
    { refreshToken: "new", analytics: true, refreshExpiresAt: Infinity },
    posted,
  );
  expect(data).toEqual({
    reconnect: false,
    listings: { 123: { watchers: 3, views: 14 }, 456: { watchers: 0 } },
  });
  const query = new URL(fetch.mock.calls[1][0]).searchParams;
  expect(query.get("filter")).toBe(
    "date_range:[20260301..20260330],listing_ids:{123|456}",
  );
  expect(query.get("metric")).toBe("LISTING_VIEWS_TOTAL");
});

it.each([403, 429])(
  "keeps watchers when the report returns %i",
  async (status) => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockImplementationOnce(active)
        .mockResolvedValueOnce(new Response("", { status })),
    );
    const data = await engagement(
      {
        refreshToken: String(status),
        analytics: true,
        refreshExpiresAt: Infinity,
      },
      posted,
    );
    expect(data.reconnect).toBe(status === 403);
    expect(data.listings["123"]).toEqual({ watchers: 3 });
  },
);
