import type { Hono } from "hono";
import { z } from "zod";
import type { Message, RealtimeEvent } from "../shared/types";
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
    // Devices can register to ring for direct message huddles.
    rings: true,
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

// Devices that ring for direct message huddles. Android rings through its
// FCM token, iOS through a separate PushKit VoIP token, which like the
// regular token belongs to one session at a time.
export const pushRingSchema = `
  ALTER TABLE push_devices ADD COLUMN rings INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE push_devices ADD COLUMN voip_hash TEXT;
  CREATE UNIQUE INDEX push_devices_voip ON push_devices(voip_hash)
    WHERE voip_hash IS NOT NULL;
`;

// Apple tokens are variable-length binary data, transported as hex.
const appleToken = z
  .string()
  .regex(/^(?:[0-9a-fA-F]{2}){16,256}$/)
  .toLowerCase();
const registration = z.discriminatedUnion("platform", [
  z.strictObject({
    platform: z.literal("ios"),
    token: appleToken,
    // With a VoIP token, a ring reports an incoming call to CallKit.
    voipToken: appleToken.optional(),
  }),
  z.strictObject({
    platform: z.literal("android"),
    token: z
      .string()
      .min(20)
      .max(4096)
      .regex(/^[A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)?$/),
    // The app shows an incoming huddle for ring pushes.
    rings: z.boolean().optional(),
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
    const device = await json(c, registration);
    const { platform, token } = device;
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
      const voipToken =
        device.platform === "ios" ? device.voipToken : undefined;
      const rings = device.platform === "ios" ? !!voipToken : !!device.rings;
      store.db
        .query(
          "INSERT OR REPLACE INTO push_devices(session_hash,platform,token_hash,encrypted,rings,voip_hash) VALUES(?,?,?,?,?,?)",
        )
        .run(
          session,
          platform,
          digest(token),
          encrypt(config, JSON.stringify({ owner, token, voipToken })),
          Number(rings),
          voipToken ? digest(`voip:${voipToken}`) : null,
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
  rings: number;
}

const devicesOf = `
  SELECT p.session_hash,p.platform,p.encrypted,p.rings,s.user_id FROM push_devices p
    JOIN sessions s ON s.token_hash=p.session_hash
  WHERE s.user_id IN (SELECT value FROM json_each(?)) AND s.expires_at>?`;

async function deliver(
  store: Store,
  device: Device,
  provider: Provider,
  data: PushData,
) {
  const { config, db } = store;
  const { session_hash, user_id, encrypted } = device;
  const stored: { owner: string; token: string; voipToken?: string } =
    JSON.parse(decrypt(config, encrypted));
  if (stored.owner !== binding(config, provider, session_hash, user_id)) return;
  // iOS rings arrive through PushKit, everything else through the app token.
  const token =
    data.kind === "ring" && device.platform === "ios"
      ? stored.voipToken
      : stored.token;
  if (!token) return;

  // A queued job or an OAuth exchange can outlive a session, a mute change,
  // or a device reassignment. Recheck just before each actual send. Each PUT
  // has fresh ciphertext, even if the device refreshed with an identical token.
  // Stopping a ring needs only a current registration: muting the
  // conversation meanwhile must not leave a phone ringing.
  const current = () =>
    Boolean(
      data.kind === "ring-stop"
        ? db
            .query(
              `
    SELECT 1 FROM push_devices p JOIN sessions s ON s.token_hash=p.session_hash
      JOIN users u ON u.id=s.user_id
    WHERE p.session_hash=? AND p.encrypted=? AND u.id=? AND u.disabled=0 AND s.expires_at>?
  `,
            )
            .get(session_hash, encrypted, user_id, Date.now())
        : db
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

// Phones ring for at most 30 seconds. Until then, whose devices each new
// direct message huddle rang: they stop once that member joins or declines,
// the huddle ends or its notice is deleted. Lost on restart, when phones
// simply ring until they give up.
const RINGING_MS = 45_000;
const ringing = new WeakMap<
  Store,
  Map<string, { conversationId: string; until: number; userIds: Set<string> }>
>();

function rang(store: Store, message: Message, userIds: string[]) {
  if (!userIds.length) return;
  let live = ringing.get(store);
  if (!live) ringing.set(store, (live = new Map()));
  const now = Date.now();
  for (const [id, ring] of live) if (ring.until < now) live.delete(id);
  live.set(message.id, {
    conversationId: message.conversationId,
    until: now + RINGING_MS,
    userIds: new Set(userIds),
  });
}

/** Stop ringing for members who joined or declined, or for everyone once the huddle is over. */
export function stopRings(store: Store, event: RealtimeEvent) {
  const id =
    event.type === "message.updated"
      ? event.message.id
      : event.type === "message.deleted"
        ? event.messageId
        : undefined;
  const live = ringing.get(store);
  const ring = id && live?.get(id);
  if (!id || !live || !ring) return;
  if (ring.until < Date.now()) {
    live.delete(id);
    return;
  }
  const state =
    event.type === "message.updated" ? event.message.huddleState : undefined;
  const done = [...ring.userIds].filter(
    (userId) =>
      !state ||
      state.endedAt !== null ||
      state.participantIds.includes(userId) ||
      state.declinedIds.includes(userId),
  );
  if (!done.length) return;
  for (const userId of done) ring.userIds.delete(userId);
  if (!ring.userIds.size) live.delete(id);
  const { config, db } = store;
  const devices = db
    .query<Device, [string, number]>(`${devicesOf} AND p.rings=1`)
    .all(JSON.stringify(done), Date.now());
  void Promise.allSettled(
    devices.map((device) => {
      const provider = config.push[device.platform];
      if (!provider) return;
      return deliver(store, device, provider, {
        server: config.appUrl,
        userId: device.user_id,
        conversationId: ring.conversationId,
        messageId: id,
        kind: "ring-stop",
      });
    }),
  );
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
    .query<Device, [string, number, string]>(`${devicesOf} AND s.user_id<>?`)
    .all(JSON.stringify(recipientIds), Date.now(), message.author.id);
  const mentions = new Set(message.mentionIds);
  // A new huddle in a direct message rings the devices registered for it.
  // Other devices, and huddles in channels, get a single notification.
  const ring =
    message.huddleState?.endedAt === null &&
    store.getConversation(message.conversationId)?.kind === "dm";
  const rings = (device: Device) =>
    ring && device.rings === 1 && Boolean(config.push[device.platform]);
  if (ring)
    rang(
      store,
      message,
      devices.filter(rings).map((device) => device.user_id),
    );
  // A tap on a thread-only reply opens its thread.
  const threadRootId = message.threadOnly ? message.threadRootId : undefined;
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
          ? rings(device)
            ? "ring"
            : "huddle"
          : mentions.has(device.user_id)
            ? "mention"
            : "message",
        ...(threadRootId ? { threadRootId } : {}),
      });
    }),
  );
}
