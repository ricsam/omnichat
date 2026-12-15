// The Omnichat push relay (docs/push-protocol.md). It holds the official
// apps' APNs key and Firebase account and delivers end-to-end encrypted
// notifications for any Omnichat server, without accounts: a phone seals its
// provider token together with its server's public key for the relay, and the
// relay delivers only requests that server signed. It stores nothing; every
// limit lives in memory.
import { createHash } from "node:crypto";
import { connect } from "node:http2";
import { z } from "zod";
import {
  KEY_ID,
  openRegistration,
  relayKeyFromPem,
  verifyRequest,
  type RelayPrivateKey,
} from "../push-crypto";
import {
  apnsSettings,
  apnsTransport,
  bounded,
  encryptedApnsRequest,
  encryptedFcmData,
  fcmSettings,
  fcmTransport,
  type EncryptedPush,
  type Network,
  type Outcome,
} from "../push-providers";

export interface RelayOptions {
  keys: RelayPrivateKey[];
  apns?: {
    topic: string;
    environment: "production" | "sandbox";
    post: ReturnType<typeof apnsTransport>["post"];
  };
  fcm?: {
    packageName: string;
    post: ReturnType<typeof fcmTransport>["post"];
  };
  maxAgeDays: number;
  limits: { alerts: number; calls: number; cancels: number; server: number };
  now?: () => number;
}

const MAX_BODY = 8 * 1024;
const CLOCK_SKEW = 300; // seconds a server's clock may differ from the relay's
const REPLAY_WINDOW = 2 * CLOCK_SKEW * 1000;

const appleToken = z.string().regex(/^(?:[0-9a-f]{2}){16,256}$/);
const claims = z.discriminatedUnion("platform", [
  z.object({
    v: z.literal(1),
    app: z.string().max(255),
    platform: z.literal("ios"),
    environment: z.enum(["production", "sandbox"]),
    token: appleToken,
    voipToken: appleToken.optional(),
    server: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    iat: z.number().int().nonnegative(),
  }),
  z.object({
    v: z.literal(1),
    app: z.string().max(255),
    platform: z.literal("android"),
    token: z
      .string()
      .min(20)
      .max(4096)
      .regex(/^[A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)?$/),
    server: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    iat: z.number().int().nonnegative(),
  }),
]);
type Claims = z.infer<typeof claims>;

const pushBody = z.strictObject({
  registration: z
    .string()
    .max(4096)
    .regex(/^[A-Za-z0-9_-]{1,16}\.[A-Za-z0-9_-]{100,}$/),
  class: z.enum(["alert", "call", "cancel"]),
  key: z.string().regex(KEY_ID),
  // 2816 bytes of padded plaintext with nonce and tag, in base64url.
  payload: z
    .string()
    .min(40)
    .max(3800)
    .regex(/^[A-Za-z0-9_-]+$/),
});

/** Counts per key and minute: the window starts with its first request. */
class Limiter {
  private windows = new Map<string, { start: number; count: number }>();
  constructor(private now: () => number) {}
  allow(key: string, perMinute: number) {
    const now = this.now();
    const window = this.windows.get(key);
    if (!window || now - window.start >= 60_000) {
      if (this.windows.size > 100_000) this.sweep(now);
      this.windows.set(key, { start: now, count: 1 });
      return true;
    }
    return ++window.count <= perMinute;
  }
  private sweep(now: number) {
    for (const [key, window] of this.windows)
      if (now - window.start >= 60_000) this.windows.delete(key);
  }
}

/** Opened registrations by their sealed text: a busy server repeats them. */
class Cache<V> {
  private entries = new Map<string, V>();
  constructor(private size: number) {}
  get(key: string) {
    const value = this.entries.get(key);
    if (value !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, value);
    }
    return value;
  }
  set(key: string, value: V) {
    this.entries.delete(key);
    this.entries.set(key, value);
    if (this.entries.size > this.size)
      this.entries.delete(this.entries.keys().next().value!);
  }
}

const json = (status: number, body: object) =>
  Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
const failure = (status: number, error: string) => json(status, { error });

async function readLimited(request: Request) {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > MAX_BODY) return;
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body)
    for await (const chunk of request.body) {
      size += chunk.length;
      if (size > MAX_BODY) return;
      chunks.push(chunk);
    }
  return Buffer.concat(chunks);
}

export function createRelay(options: RelayOptions) {
  const now = options.now ?? Date.now;
  const keys = new Map(options.keys.map((key) => [key.id, key]));
  const opened = new Cache<Claims | null>(10_000);
  const seen = new Map<string, number>(); // signature → expiry, against replays
  const limiter = new Limiter(now);
  const run = bounded(64, 4096);
  const counts: Record<string, number> = {};
  const count = (outcome: string) => {
    counts[outcome] = (counts[outcome] ?? 0) + 1;
  };

  function open(sealed: string): Claims | null {
    const cached = opened.get(sealed);
    if (cached !== undefined) return cached;
    let result: Claims | null = null;
    try {
      const parsed = claims.safeParse(openRegistration(keys, sealed));
      if (parsed.success) result = parsed.data;
    } catch {
      // Not sealed for one of our keys, or tampered with.
    }
    opened.set(sealed, result);
    return result;
  }

  function replayed(signature: string) {
    const time = now();
    if (seen.size > 50_000)
      for (const [key, expiry] of seen) if (expiry < time) seen.delete(key);
    const expiry = seen.get(signature);
    if (expiry && expiry >= time) return true;
    seen.set(signature, time + REPLAY_WINDOW);
    return false;
  }

  /** Why this relay can't deliver to a registration at all, if it can't. */
  function unservable(registration: Claims, pushClass: string) {
    if (registration.platform === "ios") {
      const apns = options.apns;
      if (!apns) return failure(503, "iOS delivery is not configured");
      if (
        registration.app !== apns.topic ||
        registration.environment !== apns.environment
      )
        return failure(410, "This relay cannot reach that app");
      if (pushClass === "call" && !registration.voipToken)
        return failure(400, "The phone has no VoIP token");
      return;
    }
    if (!options.fcm) return failure(503, "Android delivery is not configured");
    if (registration.app !== options.fcm.packageName)
      return failure(410, "This relay cannot reach that app");
  }

  async function deliver(registration: Claims, push: EncryptedPush) {
    if (registration.platform === "ios") {
      const apns = options.apns!;
      const token =
        push.class === "call" ? registration.voipToken! : registration.token;
      const outcome = await run(
        () => true,
        (current) =>
          apns.post(token, encryptedApnsRequest(apns.topic, push), current),
      );
      return reply(outcome);
    }
    const fcm = options.fcm!;
    const outcome = await run(
      () => true,
      (current) =>
        fcm.post(
          {
            token: registration.token,
            data: encryptedFcmData(push),
            android: {
              priority: "HIGH",
              ttl: "0s",
              restrictedPackageName: fcm.packageName,
            },
          },
          current,
        ),
    );
    return reply(outcome);
  }

  function reply(outcome: Outcome | undefined) {
    count(outcome ?? "busy");
    if (outcome === "sent") return json(200, { ok: true });
    if (outcome === "unregistered")
      return failure(410, "The phone's registration is gone");
    if (outcome === "failed") return failure(502, "Delivery failed");
    return failure(503, "The relay is busy");
  }

  async function push(request: Request) {
    const body = await readLimited(request);
    if (!body) return failure(413, "Request too large");
    const timestamp = request.headers.get("omnichat-push-timestamp") ?? "";
    const signature = request.headers.get("omnichat-push-signature") ?? "";
    if (!/^\d{1,12}$/.test(timestamp) || !signature)
      return failure(401, "Missing signature");
    if (Math.abs(now() / 1000 - Number(timestamp)) > CLOCK_SKEW)
      return failure(401, "Check the server's clock");
    let parsed: z.infer<typeof pushBody>;
    try {
      parsed = pushBody.parse(JSON.parse(body.toString("utf8")));
    } catch {
      return failure(400, "Invalid request");
    }
    // Not sealed for one of this relay's keys (an old key after a rotation,
    // or corrupt): the server can forget it, the app registers again.
    const registration = open(parsed.registration);
    if (!registration) return failure(410, "Invalid registration");
    const age = now() / 1000 - registration.iat;
    if (age > options.maxAgeDays * 86_400)
      return failure(403, "The registration expired");
    // The phone's clock set `iat`, and phones' clocks may run fast.
    if (age < -86_400) return failure(400, "Invalid registration");
    if (!verifyRequest(registration.server, timestamp, body, signature))
      return failure(401, "Invalid signature");
    if (replayed(signature)) return failure(409, "Replayed request");
    const refused = unservable(registration, parsed.class);
    if (refused) return refused;
    const device = createHash("sha256")
      .update(`${registration.platform}:${registration.token}`)
      .digest("hex");
    const { limits } = options;
    const perDevice =
      parsed.class === "call"
        ? limits.calls
        : parsed.class === "cancel"
          ? limits.cancels
          : limits.alerts;
    if (
      !limiter.allow(`${parsed.class}:${device}`, perDevice) ||
      !limiter.allow(`server:${registration.server}`, limits.server)
    ) {
      count("limited");
      return failure(429, "Too many notifications");
    }
    try {
      return await deliver(registration, {
        class: parsed.class,
        key: parsed.key,
        payload: parsed.payload,
      });
    } catch (error) {
      // A network failure or timeout talking to APNs or FCM. Log only its
      // kind: messages can quote requests.
      count("provider-error");
      console.warn(
        JSON.stringify({
          relay: "provider-error",
          platform: registration.platform,
          error: error instanceof Error ? error.name : "unknown",
        }),
      );
      return failure(502, "Delivery failed");
    }
  }

  return {
    counts,
    async fetch(request: Request): Promise<Response> {
      const { pathname } = new URL(request.url);
      if (pathname === "/v1/push") {
        if (request.method !== "POST") return failure(405, "Use POST");
        try {
          return await push(request);
        } catch {
          count("error");
          return failure(500, "Relay error");
        }
      }
      if (request.method !== "GET" && request.method !== "HEAD")
        return failure(405, "Method not allowed");
      if (pathname === "/healthz") return new Response("ok\n");
      if (pathname === "/v1/keys")
        return json(200, {
          keys: options.keys.map((key) => ({
            id: key.id,
            publicKey: key.publicKey.toString("base64url"),
          })),
          ...(options.apns && {
            ios: {
              app: options.apns.topic,
              environment: options.apns.environment,
            },
          }),
          ...(options.fcm && { android: { app: options.fcm.packageName } }),
        });
      if (pathname === "/")
        return new Response(
          "Omnichat push relay. It delivers end-to-end encrypted notifications from Omnichat servers to the official Omnichat apps.\nhttps://github.com/ricsam/omnichat/blob/main/docs/push.md\n",
          { headers: { "Content-Type": "text/plain; charset=utf-8" } },
        );
      return failure(404, "Not found");
    },
  };
}

function positive(value: string | undefined, fallback: number, name: string) {
  const n = value === undefined || value === "" ? fallback : Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`${name} is invalid`);
  return n;
}

/** The relay's settings from its environment (deploy/relay/README.md). */
export function relayOptions(
  env: Record<string, string | undefined>,
  network: Network = { connect, fetch },
): RelayOptions {
  const keys: RelayPrivateKey[] = [];
  for (const prefix of ["RELAY_HPKE", "RELAY_HPKE_PREVIOUS"]) {
    const id = env[`${prefix}_KEY_ID`];
    const pem = env[`${prefix}_PRIVATE_KEY`];
    if (!id && !pem) continue;
    if (!id || !pem)
      throw new Error(`Set both ${prefix}_KEY_ID and ${prefix}_PRIVATE_KEY`);
    keys.push(relayKeyFromPem(id, pem));
  }
  if (!keys.length)
    throw new Error(
      "RELAY_HPKE_KEY_ID and RELAY_HPKE_PRIVATE_KEY are required",
    );
  if (new Set(keys.map((key) => key.id)).size !== keys.length)
    throw new Error("The relay's key IDs must differ");
  const apple = apnsSettings(env);
  const google = fcmSettings(env);
  if (!apple && !google) throw new Error("Configure APNs, FCM or both");
  return {
    keys,
    apns: apple && {
      topic: apple.topic,
      environment: apple.environment,
      post: apnsTransport(
        network,
        apple.team,
        apple.kid,
        apple.environment,
        apple.pem,
      ).post,
    },
    fcm: google && {
      packageName: google.packageName,
      post: fcmTransport(network, google.json).post,
    },
    maxAgeDays: positive(
      env.RELAY_REGISTRATION_MAX_AGE_DAYS,
      60,
      "RELAY_REGISTRATION_MAX_AGE_DAYS",
    ),
    limits: {
      alerts: positive(
        env.RELAY_DEVICE_ALERTS_PER_MINUTE,
        60,
        "RELAY_DEVICE_ALERTS_PER_MINUTE",
      ),
      calls: positive(
        env.RELAY_DEVICE_CALLS_PER_MINUTE,
        10,
        "RELAY_DEVICE_CALLS_PER_MINUTE",
      ),
      cancels: positive(
        env.RELAY_DEVICE_CANCELS_PER_MINUTE,
        30,
        "RELAY_DEVICE_CANCELS_PER_MINUTE",
      ),
      server: positive(
        env.RELAY_SERVER_PUSHES_PER_MINUTE,
        6000,
        "RELAY_SERVER_PUSHES_PER_MINUTE",
      ),
    },
  };
}
