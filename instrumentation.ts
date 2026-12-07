// Runs once when the Next.js server starts: wait for the database (it may
// still be starting after a Docker or host restart), bring the schema up to
// date before any request is served, then start the background worker.
//
// Next.js only logs an error thrown from register() and keeps serving, with
// every request failing. So a failure here exits the process instead, and
// `restart: unless-stopped` starts a fresh container that tries again.
//
// LISTER_WORKER=off starts the server without the worker (a second instance
// pointed at the same database for debugging, or a request-only test run).
// Unit tests and `next build` never call register(), so they need nothing.
//
// The `if (... === "nodejs") { ... }` shape (rather than an early return) is
// load-bearing: instrumentation.ts is bundled for both the Node.js and Edge
// runtimes (middleware.ts runs on Edge), and webpack only skips resolving the
// Node-only chunk (mysql2, drizzle-orm) for the Edge build when the guard is
// a single statically-eliminable block. An early return left the rest of the
// function reachable in the Edge bundle and broke `next build`.
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    try {
      const { accessCodeDisabled } = await import("./lib/access");
      if (accessCodeDisabled()) {
        console.warn(
          "[lister] ACCESS_CODE_DISABLED is set: the access-code login is OFF and every page and API is open to anyone who can reach this server. Use it only behind another login such as Cloudflare Access.",
        );
      }

      const { runMigrations } = await import("./lib/server/migrate");
      await runMigrations();

      // Every OpenAI call (lib/ai-usage.ts measuredMessage) lands in ai_usage.
      const [{ setUsageSink }, { usageSink }] = await Promise.all([
        import("./lib/ai-usage"),
        import("./lib/server/usage"),
      ]);
      setUsageSink(usageSink);

      // Automated tests only (see lib/server/fake-gate.ts): swap OpenAI and eBay
      // for deterministic fakes before the worker claims any job.
      const { fakeProvidersEnabled } = await import("./lib/server/fake-gate");
      if (fakeProvidersEnabled()) {
        const [{ registerFakeProviders }, { fakeProviders }] = await Promise.all([
          import("./lib/server/providers"),
          import("./lib/server/fake-providers"),
        ]);
        registerFakeProviders(fakeProviders);
        console.warn(
          "[lister] FAKE providers active: OpenAI and eBay are simulated (NODE_ENV=test, LISTER_FAKE_PROVIDERS=1).",
        );
      }

      // Hourly: finish abandoned uploads, delete long-removed photo files.
      // Skips itself when LISTER_WORKER=off.
      const { startHousekeeping } = await import("./lib/server/housekeeping");
      startHousekeeping();

      const { registerAllHandlers } = await import("./lib/server/jobs");
      registerAllHandlers();
      if (process.env.LISTER_WORKER === "off") {
        console.info("[worker] LISTER_WORKER=off — background jobs will not run");
      } else {
        const { startWorker } = await import("./lib/server/worker");
        startWorker();
      }
    } catch (e) {
      console.error("[lister] startup failed; exiting so Docker restarts the container", e);
      process.exit(1);
    }
  }
}
