import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import type { Config } from "./config";
import type { SessionRow, Store, UserRow } from "./store";

export type AppEnv = {
  Bindings: { remoteAddress?: string };
  Variables: { user: UserRow; session: SessionRow };
};
export type AppContext = Context<AppEnv>;
export const opaque = () => randomBytes(32).toString("base64url");
export const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export const passwordHash = (password: string) =>
  Bun.password.hash(password, {
    algorithm: "argon2id",
    memoryCost: 19456,
    timeCost: 2,
  });
export const fail = (
  status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 429 | 503,
  message: string,
): never => {
  throw new HTTPException(status, { message });
};
export const secureCookies = (config: Config) =>
  config.appUrl.startsWith("https:");
export const sessionCookieName = (config: Config) =>
  secureCookies(config) ? "__Host-omnichat_session" : "omnichat_session";
export const oidcCookieName = (config: Config) =>
  secureCookies(config) ? "__Host-omnichat_oidc" : "omnichat_oidc";
export const SESSION_MS = 7 * 24 * 60 * 60 * 1000;

export function encrypt(config: Config, text: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    createHash("sha256").update(config.secret).digest(),
    iv,
  );
  cipher.setAAD(Buffer.from("omnichat:v1"));
  const encrypted = Buffer.concat([
    cipher.update(text, "utf8"),
    cipher.final(),
  ]);
  return [
    "v1",
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    encrypted.toString("base64url"),
  ].join(".");
}
export function decrypt(config: Config, value: string): string {
  const [version, iv, tag, data, extra] = value.split(".");
  if (version !== "v1" || !iv || !tag || data === undefined || extra)
    throw new Error("Invalid encrypted value");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    createHash("sha256").update(config.secret).digest(),
    Buffer.from(iv, "base64url"),
  );
  decipher.setAAD(Buffer.from("omnichat:v1"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(data, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}
export function setOpaqueCookie(
  c: AppContext,
  config: Config,
  name: string,
  value: string,
  maxAge: number,
) {
  setCookie(c, name, value, {
    httpOnly: true,
    secure: secureCookies(config),
    sameSite: "Lax",
    path: "/",
    maxAge,
  });
}
export function sessionFromRequest(
  c: AppContext,
  config: Config,
  store: Store,
): { user: UserRow; session: SessionRow } | null {
  const token = getCookie(c, sessionCookieName(config));
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const session = store.db
    .query<SessionRow, [string]>("SELECT * FROM sessions WHERE token_hash=?")
    .get(digest(token));
  if (!session) return null;
  const user = store.getUser(session.user_id);
  if (session.expires_at <= Date.now() || !user || user.disabled) {
    store.db
      .query("DELETE FROM sessions WHERE token_hash=?")
      .run(session.token_hash);
    return null;
  }
  return { user, session };
}
export function createSession(
  c: AppContext,
  config: Config,
  store: Store,
  userId: string,
) {
  // Rotate a prior session when logging in; never accept a caller-selected session token.
  const previous = getCookie(c, sessionCookieName(config));
  if (previous)
    store.db
      .query("DELETE FROM sessions WHERE token_hash=?")
      .run(digest(previous));
  const token = opaque();
  store.db
    .query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)")
    .run(digest(token), userId, Date.now() + SESSION_MS);
  // Bound remembered sessions per user.
  store.db
    .query(
      "DELETE FROM sessions WHERE user_id=? AND token_hash NOT IN (SELECT token_hash FROM sessions WHERE user_id=? ORDER BY expires_at DESC LIMIT 20)",
    )
    .run(userId, userId);
  setOpaqueCookie(
    c,
    config,
    sessionCookieName(config),
    token,
    SESSION_MS / 1000,
  );
}
export class RateLimiter {
  private buckets = new Map<string, { count: number; reset: number }>();
  take(key: string, max: number, windowMs: number): boolean {
    const now = Date.now();
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.reset <= now) {
      if (this.buckets.size >= 10000) {
        for (const [k, b] of this.buckets)
          if (b.reset <= now) this.buckets.delete(k);
        if (this.buckets.size >= 10000 && !this.buckets.has(key)) return false;
      }
      bucket = { count: 0, reset: now + windowMs };
      this.buckets.set(key, bucket);
    }
    return ++bucket.count <= max;
  }
}
export function rateLimit(
  c: AppContext,
  limiter: RateLimiter,
  key: string,
  max: number,
  windowMs: number,
) {
  if (!limiter.take(key, max, windowMs)) {
    c.header("Retry-After", String(Math.ceil(windowMs / 1000)));
    fail(429, "Too many requests; try again later");
  }
}
export async function readBoundedBody(
  request: Request,
  max: number,
): Promise<Uint8Array> {
  const length = request.headers.get("content-length");
  if (length && (!/^\d+$/.test(length) || Number(length) > max))
    fail(413, "Request is too large");
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel();
        fail(413, "Request is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new Uint8Array(Buffer.concat(chunks, total));
}
