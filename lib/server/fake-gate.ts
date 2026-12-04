// Fake OpenAI/eBay providers exist for automated tests only. They switch on
// only when the RUNTIME environment has NODE_ENV=test and
// LISTER_FAKE_PROVIDERS=1.
//
// The NODE_ENV key is built at runtime on purpose: Next.js replaces every
// literal `process.env.NODE_ENV` in server bundles with "production" at build
// time ("development" under `next dev`), so a plain read could never see
// "test" inside the Next server. The Docker image's standalone server.js sets
// NODE_ENV=production before any app code loads, so the production container
// can't switch fakes on.
const NODE_ENV_KEY = ["NODE", "ENV"].join("_");

export function runtimeNodeEnv(): string | undefined {
  return process.env[NODE_ENV_KEY];
}

export function fakeProvidersEnabled(): boolean {
  return runtimeNodeEnv() === "test" && process.env.LISTER_FAKE_PROVIDERS === "1";
}
