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
import {
  type Network,
  type PushData,
  pushClass,
  pushConfig,
} from "./push-providers";
import {
  type ContentKey,
  type PayloadFields,
  KEY_ID,
  encryptPayload,
  fromBase64url,
} from "./push-crypto";
import { type NotificationText, notificationText } from "./push-content";

export function loadPushConfig(
  env: Record<string, string | undefined>,
  options: { secret?: string; production?: boolean; network?: Network } = {},
) {
  return pushConfig(env, options);
}

export function pushCapabilities(config: Config) {
  const { ios, android, relay } = config.push;
  return {
    // Direct delivery with the server's own credentials, which apps from
    // before the relay understand. `apns` and `fcm` name the app it reaches.
    ios: Boolean(ios),
    android: Boolean(android),
    // Devices can register to ring for direct message huddles.
    rings: true,
    // Registrations may carry a content key: notifications show the sender
    // and text, encrypted for the phone (docs/push-protocol.md).
    encrypted: true,
    ...(ios && { apns: ios.target }),
    ...(android && { fcm: android.target }),
    ...(relay && { relay: { url: relay.url, serverKey: relay.serverKey } }),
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

// Registrations sealed for the push relay instead of raw provider tokens.
export const pushRelaySchema = `
  ALTER TABLE push_devices ADD COLUMN via TEXT NOT NULL DEFAULT 'direct'
    CHECK(via IN ('direct', 'relay'));
`;

// Apple tokens are variable-length binary data, transported as hex.
const appleToken = z
  .string()
  .regex(/^(?:[0-9a-fA-F]{2}){16,256}$/)
  .toLowerCase();
const fcmToken = z
  .string()
  .min(20)
  .max(4096)
  .regex(/^[A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)?$/);
// A random AES-256-GCM key the phone made for this registration.
const contentKey = z.strictObject({
  id: z.string().regex(KEY_ID),
  secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
// The phone's tokens sealed for the relay's public key (HPKE): "<key ID>.<data>".
const sealed = z
  .string()
  .max(4096)
  .regex(/^[A-Za-z0-9_-]{1,16}\.[A-Za-z0-9_-]{100,}$/);
// SHA-256 of the provider token, so that one phone has one registration.
const tokenHash = z.string().regex(/^[0-9a-f]{64}$/);
const direct = z.discriminatedUnion("platform", [
  z.strictObject({
    platform: z.literal("ios"),
    token: appleToken,
    // With a VoIP token, a ring reports an incoming call to CallKit.
    voipToken: appleToken.optional(),
    key: contentKey.optional(),
  }),
  z.strictObject({
    platform: z.literal("android"),
    token: fcmToken,
    // The app shows an incoming huddle for ring pushes.
    rings: z.boolean().optional(),
    key: contentKey.optional(),
  }),
]);
const relayed = z.strictObject({
  platform: z.enum(["ios", "android"]),
  relay: sealed,
  tokenHash,
  rings: z.boolean().optional(),
  key: contentKey,
});
const registration = z.union([direct, relayed]);
const revocation = z.union([
  direct,
  relayed,
  z.strictObject({ platform: z.enum(["ios", "android"]), tokenHash }),
]);

// Encrypt the binding alongside the token. Neither copying ciphertext between
// sessions nor restoring a database under another origin/app transfers consent.
function binding(config: Config, scope: string, session: string, user: string) {
  return digest(JSON.stringify([config.appUrl, scope, session, user]));
}

const relayHash = (hash: string) => digest(`relay:${hash}`);

interface Stored {
  owner: string;
  token?: string;
  voipToken?: string;
  relay?: string;
  key?: { id: string; secret: string };
}

export function registerPush(
  app: Hono<AppEnv>,
  config: Config,
  store: Store,
  limiter: RateLimiter,
) {
  app.on(["PUT", "DELETE"], "/api/push/device", async (c) => {
    rateLimit(c, limiter, `push:${c.get("user").id}`, 30, 60_000);
    const current = sessionFromRequest(c, config, store);
    if (!current) return fail(401, "Authentication required");
    const session = current.session.token_hash;
    if (c.req.method === "DELETE") {
      // A late opt-out must not delete a refreshed token or another session's
      // registration. Allow revocation even after the operator disables push.
      const device = await json(c, revocation);
      store.db
        .query(
          "DELETE FROM push_devices WHERE session_hash=? AND platform=? AND token_hash=?",
        )
        .run(
          session,
          device.platform,
          "token" in device
            ? digest(device.token)
            : relayHash(device.tokenHash),
        );
      return c.json({ ok: true });
    }
    const device = await json(c, registration);
    const { platform } = device;
    if ("relay" in device) {
      const relay = config.push.relay;
      if (!relay)
        return fail(503, "The push relay is turned off on this server");
      const stored: Stored = {
        owner: binding(config, relay.scope, session, current.user.id),
        relay: device.relay,
        key: device.key,
      };
      store.db
        .query(
          "INSERT OR REPLACE INTO push_devices(session_hash,platform,token_hash,encrypted,rings,voip_hash,via) VALUES(?,?,?,?,?,NULL,'relay')",
        )
        .run(
          session,
          platform,
          relayHash(device.tokenHash),
          encrypt(config, JSON.stringify(stored)),
          Number(Boolean(device.rings)),
        );
      return c.json({ ok: true });
    }
    const provider = config.push[platform];
    if (!provider) return fail(503, "Push is not configured for this platform");
    const voipToken = device.platform === "ios" ? device.voipToken : undefined;
    const rings = device.platform === "ios" ? !!voipToken : !!device.rings;
    const stored: Stored = {
      owner: binding(config, provider.scope, session, current.user.id),
      token: device.token,
      voipToken,
      key: device.key,
    };
    store.db
      .query(
        "INSERT OR REPLACE INTO push_devices(session_hash,platform,token_hash,encrypted,rings,voip_hash,via) VALUES(?,?,?,?,?,?,'direct')",
      )
      .run(
        session,
        platform,
        digest(device.token),
        encrypt(config, JSON.stringify(stored)),
        Number(rings),
        voipToken ? digest(`voip:${voipToken}`) : null,
      );
    return c.json({ ok: true });
  });
}

interface Device {
  session_hash: string;
  user_id: string;
  platform: "ios" | "android";
  encrypted: string;
  rings: number;
  via: "direct" | "relay";
}

const devicesOf = `
  SELECT p.session_hash,p.platform,p.encrypted,p.rings,p.via,s.user_id FROM push_devices p
    JOIN sessions s ON s.token_hash=p.session_hash
  WHERE s.user_id IN (SELECT value FROM json_each(?)) AND s.expires_at>?`;

/** Whether this server can still reach a registration's device. */
const reachable = (config: Config, device: Device) =>
  Boolean(
    device.via === "relay" ? config.push.relay : config.push[device.platform],
  );

// The payload a phone decrypts: a flat object of strings.
function fields(data: PushData, text?: NotificationText): PayloadFields {
  const out: PayloadFields = {
    v: "1",
    server: data.server,
    userId: data.userId,
    conversationId: data.conversationId,
    messageId: data.messageId,
    kind: data.kind,
    sentAt: String(Date.now()),
  };
  if (data.threadRootId) out.threadRootId = data.threadRootId;
  if (text) {
    out.title = text.title;
    out.body = text.body;
    if (text.caller) out.caller = text.caller;
  }
  return out;
}

// APNs and FCM accept 4 KB; the encrypted, padded payload must stay below
// 2816 bytes of plaintext to fit with the envelope.
const MAX_PLAINTEXT = 2816;
function fit(payload: PayloadFields) {
  const size = () => Buffer.byteLength(JSON.stringify({ ...payload, pad: "" }));
  while (payload.body && size() > MAX_PLAINTEXT) {
    const points = Array.from(payload.body);
    const cut = Math.max(
      0,
      points.length - Math.ceil((size() - MAX_PLAINTEXT) / 2) - 8,
    );
    payload.body = `${points.slice(0, cut).join("").trimEnd()}…`;
    if (!cut) break;
  }
  return payload;
}

function sealedFor(stored: Stored, data: PushData, text?: NotificationText) {
  if (!stored.key) return;
  const key: ContentKey = {
    id: stored.key.id,
    secret: fromBase64url(stored.key.secret, 32),
  };
  return {
    class: pushClass(data.kind),
    key: key.id,
    payload: encryptPayload(key, fit(fields(data, text))),
  };
}

async function deliver(
  store: Store,
  device: Device,
  data: PushData,
  text?: NotificationText,
) {
  const { config, db } = store;
  const { session_hash, user_id, encrypted } = device;
  const stored: Stored = JSON.parse(decrypt(config, encrypted));
  const relay = device.via === "relay" ? config.push.relay : undefined;
  const provider =
    device.via === "relay" ? undefined : config.push[device.platform];
  const scope = relay?.scope ?? provider?.scope;
  if (!scope || stored.owner !== binding(config, scope, session_hash, user_id))
    return;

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
      JOIN conversations c ON c.id=m.conversation_id
      JOIN workspace_members w ON w.workspace_id=c.workspace_id AND w.user_id=u.id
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
  let outcome: "unregistered" | void;
  if (relay) {
    // The relay only ever carries ciphertext.
    const push = stored.relay ? sealedFor(stored, data, text) : undefined;
    if (!push) return;
    outcome = await relay.send(stored.relay!, push, current);
  } else {
    // iOS rings arrive through PushKit, everything else through the app token.
    const token =
      data.kind === "ring" && device.platform === "ios"
        ? stored.voipToken
        : stored.token;
    if (!token || !provider) return;
    const push = sealedFor(stored, data, text);
    outcome = await provider.send(
      token,
      push ? { encrypted: push } : { plain: data },
      current,
    );
  }
  if (outcome === "unregistered") {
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
      if (!reachable(config, device)) return;
      return deliver(store, device, {
        server: config.appUrl,
        userId: device.user_id,
        conversationId: ring.conversationId,
        messageId: id,
        kind: "ring-stop",
      });
    }),
  );
}

export function pushEnabled(config: Config) {
  return Boolean(config.push.ios || config.push.android || config.push.relay);
}

export async function notifyDevices(
  store: Store,
  message: Message,
  recipientIds: string[],
): Promise<void> {
  const { config, db } = store;
  if (!recipientIds.length || !pushEnabled(config)) return;
  const devices = db
    .query<Device, [string, number, string]>(`${devicesOf} AND s.user_id<>?`)
    .all(JSON.stringify(recipientIds), Date.now(), message.author.id)
    .filter((device) => reachable(config, device));
  const mentions = new Set(message.mentionIds);
  // A new huddle in a direct message rings the devices registered for it.
  // Other devices, and huddles in channels, get a single notification.
  const ring =
    message.huddleState?.endedAt === null &&
    store.getConversation(message.conversationId)?.kind === "dm";
  const rings = (device: Device) => ring && device.rings === 1;
  if (ring)
    rang(
      store,
      message,
      devices.filter(rings).map((device) => device.user_id),
    );
  // A tap on a thread-only reply opens its thread.
  const threadRootId = message.threadOnly ? message.threadRootId : undefined;
  // What each recipient's notification says, rendered once per person.
  const texts = new Map<string, NotificationText>();
  const textFor = (userId: string, kind: PushData["kind"]) => {
    const cached = texts.get(`${userId}:${kind}`);
    if (cached) return cached;
    const text = notificationText(store, message, userId, kind);
    texts.set(`${userId}:${kind}`, text);
    return text;
  };
  // Isolate each registration. Never log tokens, provider errors or payloads.
  await Promise.allSettled(
    devices.map((device) => {
      const kind: PushData["kind"] = message.huddle
        ? rings(device)
          ? "ring"
          : "huddle"
        : mentions.has(device.user_id)
          ? "mention"
          : "message";
      return deliver(
        store,
        device,
        {
          server: config.appUrl,
          userId: device.user_id,
          conversationId: message.conversationId,
          messageId: message.id,
          kind,
          ...(threadRootId ? { threadRootId } : {}),
        },
        textFor(device.user_id, kind),
      );
    }),
  );
}
