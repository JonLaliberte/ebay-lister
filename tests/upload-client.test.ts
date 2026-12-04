import { describe, expect, it } from "vitest";
import {
  MAX_PHOTO_BYTES,
  UploadPutError,
  isRetryableStatus,
  photoContentType,
  runUploads,
  selectPhotoFiles,
  type PhotoUploadState,
} from "@/lib/upload-client";

const file = (name: string, type: string, size = 1_000) => ({ name, type, size });
const tasks = (n: number) => Array.from({ length: n }, (_, i) => ({ photoId: `p${i}` }));

describe("choosing files", () => {
  it("accepts photos, including HEIC files the browser gives no type, and says why others are skipped", () => {
    const { accepted, rejected } = selectPhotoFiles([
      file("a.jpg", "image/jpeg"),
      file("b.HEIC", ""),
      file("notes.pdf", "application/pdf"),
      file("huge.jpg", "image/jpeg", MAX_PHOTO_BYTES + 1),
    ]);
    expect(accepted.map((f) => f.name)).toEqual(["a.jpg", "b.HEIC"]);
    expect(rejected).toEqual(["notes.pdf is not a photo.", "huge.jpg is over 60 MB."]);
  });

  it("sends the file's own type, or a type guessed from a HEIC name", () => {
    expect(photoContentType(file("a.png", "image/png"))).toBe("image/png");
    expect(photoContentType(file("b.heif", ""))).toBe("image/heic");
    expect(photoContentType(file("c", ""))).toBe("application/octet-stream");
  });

  it("retries only transient HTTP failures", () => {
    expect([0, 408, 429, 500, 503].map(isRetryableStatus)).toEqual([true, true, true, true, true]);
    expect([400, 404, 409, 413].map(isRetryableStatus)).toEqual([false, false, false, false]);
  });
});

describe("runUploads", () => {
  it("sends at most four photos at a time", async () => {
    let active = 0;
    let peak = 0;
    const result = await runUploads(
      tasks(10),
      async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
      },
      { retryDelayMs: 0 },
    );
    expect(peak).toBe(4);
    expect(result.done).toHaveLength(10);
    expect(result.failed).toEqual([]);
  });

  it("retries a failed PUT up to two times", async () => {
    let calls = 0;
    const states: PhotoUploadState[] = [];
    const result = await runUploads(
      tasks(1),
      async () => {
        calls++;
        if (calls < 3) throw new UploadPutError("Upload failed (503).", true);
      },
      { retryDelayMs: 0, onState: (_id, state) => states.push(state) },
    );
    expect(calls).toBe(3);
    expect(result.done).toEqual(["p0"]);
    expect(states).toEqual(["sending", "sending", "sending", "done"]);
  });

  it("gives up after the retries and reports the error", async () => {
    let calls = 0;
    const result = await runUploads(
      tasks(1),
      async () => {
        calls++;
        throw new UploadPutError("Network error while uploading.", true);
      },
      { retryDelayMs: 0 },
    );
    expect(calls).toBe(3);
    expect(result.failed).toEqual([{ photoId: "p0", error: "Network error while uploading." }]);
  });

  it("does not retry a refused file", async () => {
    let calls = 0;
    const result = await runUploads(
      tasks(1),
      async () => {
        calls++;
        throw new UploadPutError("Photo is too large.", false);
      },
      { retryDelayMs: 0 },
    );
    expect(calls).toBe(1);
    expect(result.failed).toHaveLength(1);
  });
});
