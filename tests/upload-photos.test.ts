import { afterEach, expect, it, vi } from "vitest";
import { uploadPhotos } from "@/lib/ebay/publish";
import { realProviders } from "@/lib/server/providers";
import { RetryLaterError } from "@/lib/server/queue";

// eBay retired the Trading API's UploadSiteHostedPictures (2026-09-30);
// photos now go through the Media API's createImageFromFile.
const MEDIA = "https://apim.ebay.com/commerce/media/v1_beta/image";
const created = (n: number, withUrl = true) =>
  new Response(
    JSON.stringify(withUrl ? { imageUrl: `https://i.ebayimg.com/${n}.jpg` } : {}),
    { status: 201, headers: { Location: `${MEDIA}/img${n}` } },
  );
const rejected = (status: number, errorId: number, message: string) =>
  new Response(JSON.stringify({ errors: [{ errorId, message }] }), { status });
const img = { mediaType: "image/jpeg", data: "AAAA" };

afterEach(() => vi.unstubAllGlobals());

it("uploads to the Media API with a bearer token and a multipart image field", async () => {
  const fetch = vi.fn(async () => created(1));
  vi.stubGlobal("fetch", fetch);
  await expect(uploadPhotos("tok", [img], "SKU-1")).resolves.toEqual(["https://i.ebayimg.com/1.jpg"]);
  const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe(`${MEDIA}/create_image_from_file`);
  expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
  const file = (init.body as FormData).get("image") as File;
  expect(file).toBeInstanceOf(Blob);
  expect(file.name).toBe("SKU-1-1.jpg");
});

it("looks the URL up from the Location header when the body has none", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(created(2, false))
    .mockResolvedValueOnce(new Response(JSON.stringify({ imageUrl: "https://i.ebayimg.com/2.jpg" })));
  vi.stubGlobal("fetch", fetch);
  await expect(uploadPhotos("tok", [img], "SKU-1")).resolves.toEqual(["https://i.ebayimg.com/2.jpg"]);
  expect(fetch.mock.calls[1][0]).toBe(`${MEDIA}/img2`);
});

it("fails with eBay's error id and message when a photo is rejected", async () => {
  const fetch = vi.fn(async () =>
    rejected(400, 190203, "The supplied image is in a format that is not supported."),
  );
  vi.stubGlobal("fetch", fetch);
  await expect(uploadPhotos("tok", [img], "SKU-1")).rejects.toThrow(
    "Some photos failed to upload to eBay. Nothing was published. eBay error 190203: The supplied image is in a format that is not supported.",
  );
  // A rejection is final: no retry that could replace its reason.
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("retries a failed photo once before giving up", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(rejected(500, 190000, "Internal error."))
    .mockResolvedValueOnce(created(3));
  vi.stubGlobal("fetch", fetch);
  await expect(uploadPhotos("tok", [img], "SKU-1")).resolves.toEqual(["https://i.ebayimg.com/3.jpg"]);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("keeps photo order and names photos from the batch offset", async () => {
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    const name = ((init?.body as FormData).get("image") as File).name;
    return new Response(JSON.stringify({ imageUrl: `https://i.ebayimg.com/${name}` }), { status: 201 });
  });
  vi.stubGlobal("fetch", fetch);
  await expect(uploadPhotos("tok", [img, img, img], "SKU-1", 12)).resolves.toEqual([
    "https://i.ebayimg.com/SKU-1-13.jpg",
    "https://i.ebayimg.com/SKU-1-14.jpg",
    "https://i.ebayimg.com/SKU-1-15.jpg",
  ]);
});

it("leaves an eBay outage that outlasts the retry to the job queue", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("Bad gateway", { status: 502 })));
  await expect(realProviders.uploadPhotos("tok", [img], "SKU-1", 0)).rejects.toBeInstanceOf(RetryLaterError);
});
