import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { loadPushConfig } from "./push";
import type { PushConfig } from "./push-providers";

export interface Config {
  production: boolean;
  appUrl: string;
  dataDir: string;
  distDir: string;
  secret: string;
  host: string;
  port: number;
  name: string;
  maxUploadBytes: number;
  allowInsecureOidc: boolean;
  giphyApiKey?: string;
  push: PushConfig;
  bootstrap?: { email: string; password: string; name: string };
  livekit?: {
    url: string;
    apiKey: string;
    apiSecret: string;
    internalUrl?: string;
  };
}

function integer(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
  key: string,
): number {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max)
    throw new Error(`${key} is invalid`);
  return n;
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): Config {
  const production = env.NODE_ENV === "production";
  const port = integer(env.PORT, 3000, 1, 65535, "PORT");
  const appUrl = env.APP_URL ?? `http://localhost:${port}`;
  let parsed: URL;
  try {
    parsed = new URL(appUrl);
  } catch {
    throw new Error("APP_URL must be an exact origin");
  }
  if (
    parsed.origin !== appUrl ||
    !["http:", "https:"].includes(parsed.protocol) ||
    (production && parsed.protocol !== "https:")
  ) {
    throw new Error(
      "APP_URL must be an exact origin, using HTTPS in production",
    );
  }
  if (production && env.ALLOW_INSECURE_OIDC === "true")
    throw new Error("Insecure OIDC is not allowed in production");
  const dataDir = resolve(env.DATA_DIR ?? "./.data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  let secret = env.APP_SECRET;
  if (!secret) {
    if (production) throw new Error("APP_SECRET is required in production");
    // Development secret persists across restarts; never fall back to a hard-coded key.
    const path = resolve(dataDir, ".app-secret");
    try {
      secret = readFileSync(path, "utf8").trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      secret = randomBytes(48).toString("base64url");
      try {
        writeFileSync(path, secret, { mode: 0o600, flag: "wx" });
      } catch (writeError) {
        if ((writeError as NodeJS.ErrnoException).code !== "EEXIST")
          throw writeError;
        secret = readFileSync(path, "utf8").trim();
      }
    }
  }
  if (secret.length < 32)
    throw new Error("APP_SECRET must contain at least 32 characters");
  const livekitValues = [
    env.LIVEKIT_URL,
    env.LIVEKIT_API_KEY,
    env.LIVEKIT_API_SECRET,
  ];
  if (livekitValues.some(Boolean) && !livekitValues.every(Boolean))
    throw new Error("All three LiveKit settings are required");
  if (env.LIVEKIT_URL) {
    const url = new URL(env.LIVEKIT_URL);
    if (
      !["ws:", "wss:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      (production && url.protocol !== "wss:")
    )
      throw new Error(
        "LIVEKIT_URL must use wss (ws is allowed in development)",
      );
  }
  if (
    Boolean(env.BOOTSTRAP_ADMIN_EMAIL) !== Boolean(env.BOOTSTRAP_ADMIN_PASSWORD)
  )
    throw new Error("Both bootstrap email and password are required");
  return {
    production,
    appUrl,
    dataDir,
    distDir: resolve(env.DIST_DIR ?? "./dist"),
    secret,
    host: env.HOST ?? "0.0.0.0",
    port,
    name: env.WORKSPACE_NAME?.trim() || "Omnichat",
    maxUploadBytes: integer(
      env.MAX_UPLOAD_BYTES,
      25 * 1024 * 1024,
      1,
      1024 * 1024 * 1024,
      "MAX_UPLOAD_BYTES",
    ),
    allowInsecureOidc: !production && env.ALLOW_INSECURE_OIDC === "true",
    giphyApiKey: env.GIPHY_API_KEY?.trim() || undefined,
    push: loadPushConfig(env, { secret, production }),
    bootstrap:
      env.BOOTSTRAP_ADMIN_EMAIL && env.BOOTSTRAP_ADMIN_PASSWORD
        ? {
            email: env.BOOTSTRAP_ADMIN_EMAIL,
            password: env.BOOTSTRAP_ADMIN_PASSWORD,
            name: env.BOOTSTRAP_ADMIN_NAME?.trim() || "Administrator",
          }
        : undefined,
    livekit:
      env.LIVEKIT_URL && env.LIVEKIT_API_KEY && env.LIVEKIT_API_SECRET
        ? {
            url: env.LIVEKIT_URL,
            apiKey: env.LIVEKIT_API_KEY,
            apiSecret: env.LIVEKIT_API_SECRET,
            internalUrl: env.LIVEKIT_INTERNAL_URL,
          }
        : undefined,
  };
}
