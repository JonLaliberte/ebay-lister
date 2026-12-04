import { afterEach, expect, it, vi } from "vitest";
import { ApiError, apiJson, apiPatch, readJson } from "@/lib/api-client";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("sends a JSON body with the given method", async () => {
  const fetchMock = vi.fn(
    async (_url: string, _init?: RequestInit) => new Response("{}"),
  );
  vi.stubGlobal("fetch", fetchMock);
  await apiPatch("/api/items/a", { revision: 1 });
  expect(fetchMock).toHaveBeenCalledWith(
    "/api/items/a",
    expect.objectContaining({
      method: "PATCH",
      body: JSON.stringify({ revision: 1 }),
      headers: { "Content-Type": "application/json" },
    }),
  );
});

it("returns the JSON body of a successful reply", async () => {
  const body = await apiJson(
    Promise.resolve(new Response(JSON.stringify({ ok: true, queued: 2 }))),
    "Could not post.",
  );
  expect(body).toEqual({ ok: true, queued: 2 });
});

it("throws an ApiError with status and body for a refused request", async () => {
  const error = await apiJson(
    Promise.resolve(
      new Response(
        JSON.stringify({ ok: false, issues: ["Enter a positive price."] }),
        { status: 422 },
      ),
    ),
    "Could not post.",
  ).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ApiError);
  expect((error as ApiError).status).toBe(422);
  expect((error as ApiError).message).toBe("Could not post.");
  expect((error as ApiError).body.issues).toEqual(["Enter a positive price."]);
});

it("uses the server's error text when there is one", async () => {
  const error = await apiJson(
    Promise.resolve(
      new Response(JSON.stringify({ ok: false, error: "Upload closed." }), {
        status: 409,
      }),
    ),
    "Could not finish the upload.",
  ).catch((e: unknown) => e);
  expect((error as ApiError).message).toBe("Upload closed.");
});

it("reads a non-JSON body as an empty object", async () => {
  expect(
    await readJson(new Response("<html>Bad gateway</html>", { status: 502 })),
  ).toEqual({});
});
