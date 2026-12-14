import type { Hono } from "hono";
import { z } from "zod";
import type { Message } from "../shared/types";
import type { Config } from "./config";
import type { Store } from "./store";
import {
  type AppEnv,
  type RateLimiter,
  decrypt,
  digest,
  encrypt,
  fail,
  rateLimit,
  sessionFromRequest,
} from "./security";
import { json } from "./validation";
import { type PushData, type Provider, providers } from "./push-providers";

export function loadPushConfig(env: Record<string, string | undefined>) {
  return providers(env);
}

export function pushCapabilities(config: Config) {
  return {
    ios: Boolean(config.push.ios),
    android: Boolean(config.push.android),
  };
}

// One installation per session, one owner per provider token. Rotation of
// either side replaces the old link; all session revocations cascade here.
export const pushSchema = `
  CREATE TABLE push_devices (
    session_hash TEXT PRIMARY KEY REFERENCES sessions(token_hash) ON DELETE CASCADE,
    platform TEXT NOT NULL CHECK(platform IN ('ios', 'android')),
    token_hash TEXT NOT NULL,
    encrypted TEXT NOT NULL,
    UNIQUE(platform, token_hash)
  );
`;

const registration = z.discriminatedUnion("platform", [
  z.strictObject({
    platform: z.literal("ios"),
    // Apple tokens are variable-length binary data, transported as hex.
    token: z
      .string()
      .regex(/^(?:[0-9a-fA-F]{2}){16,256}$/)
      .toLowerCase(),
  }),
  z.strictObject({
    platform: z.literal("android"),
    token: z
      .string()
      .min(20)
      .max(4096)
      .regex(/^[A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)?$/),
  }),
]);

// Encrypt the binding alongside the token. Neither copying ciphertext between
// sessions nor restoring a database under another origin/app transfers consent.
function binding(
  config: Config,
  provider: Provider,
  session: string,
  user: string,
) {
  return digest(JSON.stringify([config.appUrl, provider.scope, session, user]));
}

export function registerPush(
  app: Hono<AppEnv>,
  config: Config,
  store: Store,
  limiter: RateLimiter,
) {
  app.on(["PUT", "DELETE"], "/api/push/device", async (c) => {
    rateLimit(c, limiter, `push:${c.get("user").id}`, 30, 60_000);
    const { platform, token } = await json(c, registration);
    const current = sessionFromRequest(c, config, store);
    if (!current) return fail(401, "Authentication required");
    const session = current.session.token_hash;
    if (c.req.method === "DELETE") {
      // A late opt-out must not delete a refreshed token or another session's
      // registration. Allow revocation even after the operator disables push.
      store.db
        .query(
          "DELETE FROM push_devices WHERE session_hash=? AND platform=? AND token_hash=?",
        )
        .run(session, platform, digest(token));
    } else {
      const provider = config.push[platform];
      if (!provider)
        return fail(503, "Push is not configured for this platform");
      const owner = binding(config, provider, session, current.user.id);
      store.db
        .query(
          "INSERT OR REPLACE INTO push_devices(session_hash,platform,token_hash,encrypted) VALUES(?,?,?,?)",
        )
        .run(
          session,
          platform,
          digest(token),
          encrypt(config, JSON.stringify({ owner, token })),
        );
    }
    return c.json({ ok: true });
  });
}

interface Device {
  session_hash: string;
  user_id: string;
  platform: "ios" | "android";
  encrypted: string;
}

async function deliver(
  store: Store,
  device: Device,
  provider: Provider,
  data: PushData,
) {
  const { config, db } = store;
  const { session_hash, user_id, encrypted } = device;
  const { owner, token } = JSON.parse(decrypt(config, encrypted));
  if (owner !== binding(config, provider, session_hash, user_id)) return;

  // A queued job or an OAuth exchange can outlive a session, a mute change,
  // or a device reassignment. Recheck just before each actual send. Each PUT
  // has fresh ciphertext, even if the device refreshed with an identical token.
  const current = () =>
    Boolean(
      db
        .query(
          `
    SELECT 1 FROM push_devices p JOIN sessions s ON s.token_hash=p.session_hash
      JOIN users u ON u.id=s.user_id JOIN members m ON m.user_id=u.id
      LEFT JOIN do_not_disturb d ON d.user_id=u.id
    WHERE p.session_hash=? AND p.encrypted=? AND u.id=? AND u.disabled=0
      AND m.conversation_id=? AND m.muted=0 AND s.expires_at>?
      AND (d.until_ms IS NULL OR d.until_ms<=?)
  `,
        )
        .get(
          session_hash,
          encrypted,
          user_id,
          data.conversationId,
          Date.now(),
          Date.now(),
        ),
    );
  if ((await provider.send(token, data, current)) === "unregistered") {
    db.query(
      "DELETE FROM push_devices WHERE session_hash=? AND encrypted=?",
    ).run(session_hash, encrypted);
  }
}

export async function notifyDevices(
  store: Store,
  message: Message,
  recipientIds: string[],
): Promise<void> {
  const { config, db } = store;
  if (!recipientIds.length || (!config.push.ios && !config.push.android))
    return;
  const devices = db
    .query<Device, [string, string, number]>(
      `
    SELECT p.session_hash,p.platform,p.encrypted,s.user_id FROM push_devices p
      JOIN sessions s ON s.token_hash=p.session_hash
    WHERE s.user_id IN (SELECT value FROM json_each(?)) AND s.user_id<>? AND s.expires_at>?
  `,
    )
    .all(JSON.stringify(recipientIds), message.author.id, Date.now());
  const mentions = new Set(message.mentionIds);
  // Isolate each registration. Never log tokens, provider errors or payloads.
  await Promise.allSettled(
    devices.map((device) => {
      const provider = config.push[device.platform];
      if (!provider) return;
      return deliver(store, device, provider, {
        server: config.appUrl,
        userId: device.user_id,
        conversationId: message.conversationId,
        messageId: message.id,
        kind: message.huddle
          ? "huddle"
          : mentions.has(device.user_id)
            ? "mention"
            : "message",
      });
    }),
  );
}
