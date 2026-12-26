// The web process runs the worker. Next may bundle routes and instrumentation
// separately, so share the in-flight requests across both module instances.
const shared = globalThis as typeof globalThis & { listerReviews?: Map<string, AbortController> };
export const runningReviews = shared.listerReviews ??= new Map<string, AbortController>();
