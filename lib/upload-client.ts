"use client";

// Browser side of photo uploads: choose files, PUT each original to the
// server a few at a time, retry transient failures, report progress per photo.

export const MAX_PHOTO_BYTES = 60 * 1024 * 1024;
export const PUT_CONCURRENCY = 4;
export const PUT_RETRIES = 2;
export const RETRY_BASE_MS = 1_000;

export type PhotoUploadState = "waiting" | "sending" | "done" | "failed";

export class UploadPutError extends Error {
  constructor(
    message: string,
    public retryable: boolean,
    public status = 0, // 0: no answer from the server
    public code = "",
  ) {
    super(message);
  }
}

interface FileLike {
  name: string;
  type: string;
  size: number;
}

const HEIC_NAME = /\.(heic|heif)$/i;

// Some browsers give HEIC files no type; the server needs one to accept them.
export function photoContentType(file: Pick<FileLike, "name" | "type">): string {
  if (file.type) return file.type;
  return HEIC_NAME.test(file.name) ? "image/heic" : "application/octet-stream";
}

export function selectPhotoFiles<F extends FileLike>(
  files: F[],
): { accepted: F[]; rejected: string[] } {
  const accepted: F[] = [];
  const rejected: string[] = [];
  for (const f of files) {
    if (!photoContentType(f).startsWith("image/"))
      rejected.push(`${f.name} is not a photo.`);
    else if (f.size > MAX_PHOTO_BYTES) rejected.push(`${f.name} is over 60 MB.`);
    else accepted.push(f);
  }
  return { accepted, rejected };
}

// Timeouts, rate limits and server errors are worth another try; a refused
// file (wrong type, too large, upload already closed) is not.
export function isRetryableStatus(status: number): boolean {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

// XMLHttpRequest rather than fetch: only XHR reports upload progress. With
// `stallMs`, a request that makes no progress for that long is given up.
export function putPhoto(
  uploadId: string,
  photoId: string,
  file: Blob,
  contentType: string,
  onProgress: (loaded: number, total: number) => void,
  stallMs?: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    let stall: ReturnType<typeof setTimeout> | undefined;
    const watchStall = () => {
      clearTimeout(stall);
      if (stallMs) stall = setTimeout(() => xhr.abort(), stallMs);
    };
    xhr.onloadend = () => {
      clearTimeout(stall);
      signal?.removeEventListener("abort", abort);
    };
    xhr.onabort = () =>
      reject(new UploadPutError("The connection stalled while uploading.", true));
    xhr.open(
      "PUT",
      `/api/uploads/${encodeURIComponent(uploadId)}/photos/${encodeURIComponent(photoId)}`,
    );
    xhr.setRequestHeader("Content-Type", contentType);
    xhr.upload.onprogress = (e) => {
      watchStall();
      if (e.lengthComputable) onProgress(e.loaded, e.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
        return;
      }
      let message = `Upload failed (${xhr.status}).`;
      let code = "";
      try {
        const body = JSON.parse(xhr.responseText) as { error?: unknown; code?: unknown };
        if (typeof body.error === "string" && body.error) message = body.error;
        if (typeof body.code === "string") code = body.code;
      } catch {
        /* not JSON */
      }
      reject(new UploadPutError(message, isRetryableStatus(xhr.status), xhr.status, code));
    };
    xhr.onerror = () =>
      reject(new UploadPutError("Network error while uploading.", true));
    signal?.addEventListener("abort", abort, { once: true });
    watchStall();
    xhr.send(file);
  });
}

export interface UploadRunResult {
  done: string[];
  failed: { photoId: string; error: string }[];
}

// Run `put` for every task, `concurrency` at a time. A retryable failure is
// tried again up to `retries` more times, waiting a little longer each time.
export async function runUploads<T extends { photoId: string }>(
  tasks: T[],
  put: (task: T) => Promise<void>,
  opts: {
    concurrency?: number;
    retries?: number;
    retryDelayMs?: number;
    onState?: (photoId: string, state: PhotoUploadState, error?: string) => void;
  } = {},
): Promise<UploadRunResult> {
  const concurrency = opts.concurrency ?? PUT_CONCURRENCY;
  const retries = opts.retries ?? PUT_RETRIES;
  const delay = opts.retryDelayMs ?? RETRY_BASE_MS;
  const result: UploadRunResult = { done: [], failed: [] };
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
      while (cursor < tasks.length) {
        const task = tasks[cursor++];
        for (let attempt = 0; ; attempt++) {
          opts.onState?.(task.photoId, "sending");
          try {
            await put(task);
            result.done.push(task.photoId);
            opts.onState?.(task.photoId, "done");
            break;
          } catch (e) {
            const retryable = !(e instanceof UploadPutError) || e.retryable;
            if (retryable && attempt < retries) {
              await new Promise((r) => setTimeout(r, delay * (attempt + 1)));
              continue;
            }
            const error = e instanceof Error ? e.message : String(e);
            result.failed.push({ photoId: task.photoId, error });
            opts.onState?.(task.photoId, "failed", error);
            break;
          }
        }
      }
    }),
  );
  return result;
}
