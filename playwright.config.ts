import os from "node:os";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

// The browser suite runs the built server (`npm run build` first) with OpenAI
// and eBay replaced by deterministic fakes (lib/server/fake-providers.ts).
// Fakes need NODE_ENV=test AND LISTER_FAKE_PROVIDERS=1 at runtime
// (lib/server/fake-gate.ts). Needs MariaDB: `docker compose up -d db` locally,
// the service container in CI (same port).
const databaseUrl = process.env.E2E_DATABASE_URL ?? "mysql://root:lister@127.0.0.1:3307/lister_e2e";
const dataDir = path.join(os.tmpdir(), "lister-e2e-data");
const port = 3190;
// Shared with browser/auth.setup.ts and the specs. Defined here, not under
// browser/, because the Docker build type-checks this file without browser/.
export const ACCESS_CODE = "browser-test-access-code";
export const AUTH_STATE = path.join(os.tmpdir(), "lister-e2e-auth.json");

export default defineConfig({
  testDir: "./browser",
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 30_000 },
  use: { baseURL: `http://127.0.0.1:${port}`, trace: "retain-on-failure" },
  projects: [
    { name: "setup", testMatch: /auth\.setup\.ts/, use: { ...devices["Desktop Chrome"] } },
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"], storageState: AUTH_STATE },
      dependencies: ["setup"],
    },
  ],
  webServer: {
    // Fresh database and photo folder every run, then the real server.
    // (`next start` prints a warning about `output: "standalone"` once Task 12
    // sets it; it still serves the app, and the Docker image uses server.js.)
    command: `node browser/reset-e2e.mjs && npm run start -- --hostname 127.0.0.1 --port ${port}`,
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      NODE_ENV: "test",
      LISTER_FAKE_PROVIDERS: "1",
      DATABASE_URL: databaseUrl,
      DATA_DIR: dataDir,
      SESSION_SECRET: "browser-test-session-secret-at-least-32-characters",
      APP_SECRET: ACCESS_CODE,
      OPENAI_API_KEY: "not-a-real-key",
      APP_URL: `http://127.0.0.1:${port}`,
      EBAY_CLIENT_ID: "fake-client-id",
      EBAY_CLIENT_SECRET: "fake-client-secret",
      EBAY_RU_NAME: "fake-ru-name",
      // Shows "Check sold prices"; the fake answers, nothing reaches SoldComps.
      SOLDCOMPS_API_KEY: "sc_fake_browser_key",
    },
  },
});
