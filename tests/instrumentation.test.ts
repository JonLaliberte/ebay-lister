import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@/lib/server/migrate", () => ({ runMigrations: vi.fn(async () => {}) }));
vi.mock("@/lib/server/jobs", () => ({ registerAllHandlers: vi.fn() }));
vi.mock("@/lib/server/worker", () => ({ startWorker: vi.fn(() => () => {}) }));
vi.mock("@/lib/server/housekeeping", () => ({ startHousekeeping: vi.fn(() => () => {}) }));
vi.mock("@/lib/server/providers", () => ({ registerFakeProviders: vi.fn() }));

import { register } from "@/instrumentation";
import { runMigrations } from "@/lib/server/migrate";
import { registerAllHandlers } from "@/lib/server/jobs";
import { startWorker } from "@/lib/server/worker";
import { startHousekeeping } from "@/lib/server/housekeeping";
import { registerFakeProviders } from "@/lib/server/providers";
import { fakeProviders } from "@/lib/server/fake-providers";

beforeEach(() => vi.stubEnv("NEXT_RUNTIME", "nodejs"));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it("migrates, registers handlers and starts the worker", async () => {
  await register();
  expect(runMigrations).toHaveBeenCalledTimes(1);
  expect(registerAllHandlers).toHaveBeenCalledTimes(1);
  expect(startWorker).toHaveBeenCalledTimes(1);
  expect(vi.mocked(runMigrations).mock.invocationCallOrder[0]).toBeLessThan(
    vi.mocked(startWorker).mock.invocationCallOrder[0],
  );
});

it("starts housekeeping after migrations", async () => {
  await register();
  expect(startHousekeeping).toHaveBeenCalledTimes(1);
  expect(vi.mocked(runMigrations).mock.invocationCallOrder[0]).toBeLessThan(
    vi.mocked(startHousekeeping).mock.invocationCallOrder[0],
  );
});

it("does not start the worker when LISTER_WORKER=off", async () => {
  vi.stubEnv("LISTER_WORKER", "off");
  await register();
  expect(runMigrations).toHaveBeenCalledTimes(1);
  expect(startWorker).not.toHaveBeenCalled();
});

it("installs the fake providers before the worker only when the fake gate is open", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await register();
  expect(registerFakeProviders).not.toHaveBeenCalled();

  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("LISTER_FAKE_PROVIDERS", "1");
  await register();
  expect(registerFakeProviders).toHaveBeenCalledWith(fakeProviders);
  expect(vi.mocked(registerFakeProviders).mock.invocationCallOrder[0]).toBeLessThan(
    vi.mocked(startWorker).mock.invocationCallOrder[1],
  );
});

it("exits so Docker restarts the container when startup fails", async () => {
  const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const refused = Object.assign(new Error("connect ECONNREFUSED 172.19.0.2:3306"), {
    code: "ECONNREFUSED",
  });
  vi.mocked(runMigrations).mockRejectedValueOnce(refused);
  await register();
  expect(error).toHaveBeenCalledWith(expect.stringContaining("startup failed"), refused);
  expect(exit).toHaveBeenCalledWith(1);
  expect(startWorker).not.toHaveBeenCalled();
  exit.mockRestore();
  error.mockRestore();
});

it("does nothing on the edge runtime", async () => {
  vi.stubEnv("NEXT_RUNTIME", "edge");
  await register();
  expect(runMigrations).not.toHaveBeenCalled();
  expect(startWorker).not.toHaveBeenCalled();
});
