import os from "node:os";
import path from "node:path";

export const ACCESS_CODE = "browser-test-access-code";
export const AUTH_STATE = path.join(os.tmpdir(), "lister-e2e-auth.json");
