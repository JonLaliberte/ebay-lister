// Encrypted eBay connection stored in the database (ebay_connection, id = 1).
//
// We keep only the long-lived refresh token, encrypted with SESSION_SECRET.
// Short-lived access tokens are minted on demand from it. One connection
// serves every device and the background worker: the app has a single owner
// behind the access code (lib/access.ts).

import { eq } from "drizzle-orm";
import { refreshAccessToken } from "./oauth";
import { getDb } from "@/lib/server/db";
import { ebayConnection } from "@/lib/server/schema";
import { runQueuedNow } from "@/lib/server/queue";

export const EBAY_STATE_COOKIE = "ebay_oauth_state";
const ROW_ID = 1;

export interface Connection {
  analytics?: boolean; // absent on connections saved before we requested views
  refreshToken: string;
  refreshExpiresAt: number; // epoch ms
}

async function aesKey(): Promise<CryptoKey> {
  const secret = process.env.SESSION_SECRET;
  if (!secret) {
    throw new Error("SESSION_SECRET is not set. Add it to the server's environment.");
  }
  if (secret.length < 32) {
    // A short human-chosen passphrase would make the encryption
    // brute-forceable. Require real entropy.
    throw new Error(
      'SESSION_SECRET must be at least 32 characters. Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"'
    );
  }
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(secret)
  );
  return crypto.subtle.importKey("raw", hash, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

async function sealConnection(conn: Connection): Promise<string> {
  const key = await aesKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(JSON.stringify(conn));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, data)
  );
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return Buffer.from(out).toString("base64url");
}

// Null for anything unreadable: missing, sealed with another SESSION_SECRET,
// damaged, or past the refresh token's expiry.
async function openConnection(
  sealed: string | undefined
): Promise<Connection | null> {
  if (!sealed) return null;
  try {
    const raw = Buffer.from(sealed, "base64url");
    const iv = raw.subarray(0, 12);
    const ct = raw.subarray(12);
    const key = await aesKey();
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
    const conn = JSON.parse(new TextDecoder().decode(pt)) as Connection;
    if (!conn.refreshToken) return null;
    if (conn.refreshExpiresAt && conn.refreshExpiresAt < Date.now()) return null;
    return conn;
  } catch {
    return null;
  }
}

// Build a Connection from a fresh token-exchange response.
export function connectionFromToken(refreshToken: string, refreshExpiresIn?: number): Connection {
  const ttl = (refreshExpiresIn ?? 47304000) * 1000; // default ~18 months
  return { refreshToken, refreshExpiresAt: Date.now() + ttl, analytics: true };
}

// Access tokens live ~2h. Minting one per call means an extra eBay round-trip
// on every item of a batch (and risks eBay throttling the refresh grant), so
// cache them in the process, keyed by refresh token.
const tokenCache = new Map<string, { token: string; expiresAt: number }>();

export async function saveConnection(conn: Connection): Promise<void> {
  const sealed = await sealConnection(conn);
  const updatedAt = new Date();
  await getDb()
    .insert(ebayConnection)
    .values({ id: ROW_ID, sealed, updatedAt })
    .onDuplicateKeyUpdate({ set: { sealed, updatedAt } });
  tokenCache.clear();
  // Posts that were waiting for eBay to be connected run now, not when their
  // retry timer next comes round.
  await runQueuedNow("post_item", updatedAt);
}

export async function loadConnection(): Promise<Connection | null> {
  const [row] = await getDb()
    .select()
    .from(ebayConnection)
    .where(eq(ebayConnection.id, ROW_ID));
  return openConnection(row?.sealed);
}

export async function clearConnection(): Promise<void> {
  await getDb().delete(ebayConnection).where(eq(ebayConnection.id, ROW_ID));
  tokenCache.clear();
}

// Mint (or reuse) a short-lived access token from the stored connection.
// Null when eBay isn't connected.
export async function getAccessToken(): Promise<string | null> {
  const conn = await loadConnection();
  if (!conn) return null;
  return tokenForConnection(conn);
}

export async function tokenForConnection(conn: Connection): Promise<string> {
  const cached = tokenCache.get(conn.refreshToken);
  if (cached && cached.expiresAt > Date.now()) return cached.token;
  const token = await refreshAccessToken(conn.refreshToken);
  if (tokenCache.size > 100) tokenCache.clear(); // bound memory
  tokenCache.set(conn.refreshToken, {
    token: token.access_token,
    // Refresh 5 minutes before eBay's stated expiry.
    expiresAt: Date.now() + Math.max(60, (token.expires_in ?? 7200) - 300) * 1000,
  });
  return token.access_token;
}
