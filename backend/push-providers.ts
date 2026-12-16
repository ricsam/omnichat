import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import {
  connect,
  sensitiveHeaders,
  type ClientHttp2Session,
  type SecureClientSessionOptions,
} from "node:http2";
import { z } from "zod";
import { serverSigningKey, signRequest, type SigningKey } from "./push-crypto";

export interface PushData {
  server: string;
  userId: string;
  conversationId: string;
  messageId: string;
  // `ring` starts and `ring-stop` ends ringing for a direct message huddle on
  // a device registered for rings. Other devices get `huddle` instead.
  kind: "message" | "mention" | "huddle" | "ring" | "ring-stop";
  // Set for a thread-only reply, which opens in its thread.
  threadRootId?: string;
}

/** How a push is delivered: an alert, a VoIP call (iOS) or a silent cancel. */
export type PushClass = "alert" | "call" | "cancel";
export const pushClass = (kind: PushData["kind"]): PushClass =>
  kind === "ring" ? "call" : kind === "ring-stop" ? "cancel" : "alert";

/** A notification only the phone can read (docs/push-protocol.md). */
export interface EncryptedPush {
  class: PushClass;
  key: string; // the content key's ID
  payload: string;
}

// Apps registered before encryption get the generic plaintext payloads.
export type Outgoing = { plain: PushData } | { encrypted: EncryptedPush };

export type Outcome = "sent" | "unregistered" | "failed" | "skipped";

export interface Provider {
  scope: string;
  // What /api/config advertises, so that an app can tell whether this server
  // can reach it at all.
  target:
    | { topic: string; environment: "production" | "sandbox" }
    | { packageName: string };
  send(
    token: string,
    message: Outgoing,
    current: () => boolean,
  ): Promise<"unregistered" | void>;
}

// Tests inject in-process transports, not alternate provider URLs.
export interface Network {
  connect(
    authority: string,
    options: SecureClientSessionOptions,
  ): ClientHttp2Session;
  fetch(url: string, init: RequestInit): Promise<Response>;
}
const TIMEOUT = 5000;
const MAX_RESPONSE = 32 * 1024;
const OAUTH = "https://oauth2.googleapis.com/token";
const seconds = () => Math.floor(Date.now() / 1000);
const encoded = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

function jwt(
  key: KeyObject,
  alg: "ES256" | "RS256",
  kid: string | undefined,
  claims: object,
) {
  const input = `${encoded({ alg, kid, typ: "JWT" })}.${encoded(claims)}`;
  const signature = sign("sha256", Buffer.from(input), {
    key,
    dsaEncoding: "ieee-p1363",
  });
  return `${input}.${signature.toString("base64url")}`;
}

// Separate per-instance/provider budgets: don't turn a slow provider and a
// busy channel into unbounded work, and don't deliver old alerts on recovery.
export function bounded(concurrency = 8, backlog = 256, wait = 15_000) {
  const waiting: Array<() => void> = [];
  let busy = 0;
  return async function run<R>(
    current: () => boolean,
    task: (current: () => boolean) => Promise<R>,
  ): Promise<R | undefined> {
    if (waiting.length >= backlog) return;
    const deadline = Date.now() + wait;
    if (busy === concurrency)
      await new Promise<void>((ready) => waiting.push(ready));
    else busy++;
    try {
      if (Date.now() < deadline)
        return await task(() => Date.now() < deadline && current());
    } finally {
      const next = waiting.shift();
      if (next) next();
      else busy--;
    }
  };
}

function apnsChannel(network: Network, host: string) {
  let channel: Promise<ClientHttp2Session> | undefined;
  return () => {
    if (channel) return channel;
    const client = network.connect(`https://${host}`, {
      servername: host,
      rejectUnauthorized: true,
    });
    const opening = new Promise<ClientHttp2Session>((resolve, reject) => {
      const discard = () => {
        clearTimeout(timer);
        if (channel === opening) channel = undefined;
        reject(new Error("APNs connection closed"));
      };
      const timer = setTimeout(() => {
        discard();
        client.destroy();
      }, TIMEOUT);
      client.on("error", discard);
      client.on("close", discard);
      client.on("goaway", () => {
        discard();
        client.close();
      });
      client.once("connect", () => {
        clearTimeout(timer);
        client.setTimeout(60_000, () => client.destroy());
        resolve(client);
      });
    });
    return (channel = opening);
  };
}

export interface ApnsRequest {
  headers: Record<string, string>;
  payload: object;
}

// A ring is a PushKit VoIP push to the device's VoIP token, which the app
// must report to CallKit at once. Apple asks not to cancel calls with more
// VoIP pushes: the app checks the huddle itself while it rings, and a silent
// background push to its regular token is only a hint to stop early.
function plainApnsRequest(topic: string, data: PushData): ApnsRequest {
  if (data.kind === "ring")
    return {
      headers: {
        "apns-topic": `${topic}.voip`,
        "apns-push-type": "voip",
        "apns-priority": "10",
      },
      payload: { aps: {}, ...data },
    };
  if (data.kind === "ring-stop")
    return {
      headers: {
        "apns-topic": topic,
        "apns-push-type": "background",
        "apns-priority": "5",
      },
      payload: { aps: { "content-available": 1 }, ...data },
    };
  const body = data.kind === "huddle" ? "Huddle started" : "New message";
  return {
    headers: { "apns-topic": topic, "apns-push-type": "alert" },
    payload: {
      aps: { alert: { title: "Omnichat", body }, sound: "default" },
      ...data,
    },
  };
}

/**
 * The same three shapes for an encrypted push. Its alert says only "New
 * notification" until the app's Notification Service Extension replaces it
 * with the decrypted sender and text (`mutable-content`).
 */
export function encryptedApnsRequest(
  topic: string,
  push: EncryptedPush,
): ApnsRequest {
  const fields = { k: push.key, e: push.payload };
  if (push.class === "call")
    return {
      headers: {
        "apns-topic": `${topic}.voip`,
        "apns-push-type": "voip",
        "apns-priority": "10",
      },
      payload: { aps: {}, ...fields },
    };
  if (push.class === "cancel")
    return {
      headers: {
        "apns-topic": topic,
        "apns-push-type": "background",
        "apns-priority": "5",
      },
      payload: { aps: { "content-available": 1 }, ...fields },
    };
  return {
    headers: { "apns-topic": topic, "apns-push-type": "alert" },
    payload: {
      aps: {
        alert: { title: "Omnichat", body: "New notification" },
        sound: "default",
        "mutable-content": 1,
      },
      ...fields,
    },
  };
}

/** FCM data messages, data-only in both cases. */
export const encryptedFcmData = (push: EncryptedPush) => ({
  c: push.class,
  k: push.key,
  e: push.payload,
});

async function postApns(
  client: ClientHttp2Session,
  bearer: string,
  token: string,
  { headers, payload }: ApnsRequest,
) {
  const request = client.request({
    ":method": "POST",
    ":path": `/3/device/${token}`,
    ...headers,
    "apns-expiration": "0",
    authorization: `bearer ${bearer}`,
    [sensitiveHeaders]: ["authorization", ":path"],
  });
  const timer = setTimeout(
    () => request.destroy(new Error("APNs timeout")),
    TIMEOUT,
  );
  try {
    let status: number | undefined;
    request.on("response", (headers) => {
      status = headers[":status"];
    });
    request.end(JSON.stringify(payload));
    let body = "";
    for await (const chunk of request) {
      if (body.length + chunk.length > MAX_RESPONSE)
        throw new Error("APNs response too large");
      body += chunk.toString("utf8");
    }
    return { status, reason: body && JSON.parse(body).reason };
  } finally {
    clearTimeout(timer);
  }
}

export type ApnsEnvironment = "production" | "sandbox";

/** One HTTP/2 connection and provider token for an APNs key. */
export function apnsTransport(
  network: Network,
  team: string,
  kid: string,
  environment: ApnsEnvironment,
  pem: string,
) {
  const key = createPrivateKey(pem.replaceAll("\\n", "\n"));
  if (
    key.asymmetricKeyType !== "ec" ||
    key.asymmetricKeyDetails?.namedCurve !== "prime256v1"
  )
    throw new Error("Expected a P-256 key");
  const host =
    environment === "sandbox"
      ? "api.sandbox.push.apple.com"
      : "api.push.apple.com";
  const open = apnsChannel(network, host);
  let auth: { token: string; iat: number } | undefined;
  return {
    async post(
      token: string,
      request: ApnsRequest,
      current: () => boolean,
    ): Promise<Outcome> {
      const client = await open();
      if (!current()) return "skipped";
      // APNs discourages refreshing more often than every 20 minutes, and
      // rejects tokens older than an hour. Reuse the token across requests.
      const iat = seconds();
      if (!auth || iat - auth.iat >= 3000) {
        auth = { token: jwt(key, "ES256", kid, { iss: team, iat }), iat };
      }
      const used = auth;
      const { status, reason } = await postApns(
        client,
        used.token,
        token,
        request,
      );
      // DeviceTokenNotForTopic: the token belongs to another app, which this
      // key can never reach (an app registered with the wrong server).
      if (
        (status === 410 && reason === "Unregistered") ||
        (status === 400 &&
          (reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic"))
      )
        return "unregistered";
      if (status === 403 && reason === "ExpiredProviderToken" && auth === used)
        auth = undefined;
      return status === 200 ? "sent" : "failed";
    },
  };
}

function apns(
  network: Network,
  team: string,
  kid: string,
  topic: string,
  environment: ApnsEnvironment,
  pem: string,
): Provider {
  const transport = apnsTransport(network, team, kid, environment, pem);
  const run = bounded();
  return {
    scope: `ios:${team}:${topic}:${environment}`,
    target: { topic, environment },
    async send(token, message, current) {
      const request =
        "plain" in message
          ? plainApnsRequest(topic, message.plain)
          : encryptedApnsRequest(topic, message.encrypted);
      const outcome = await run(current, (current) =>
        transport.post(token, request, current),
      );
      if (outcome === "unregistered") return "unregistered";
    },
  };
}

async function postGoogle(
  network: Network,
  url: string,
  headers: Record<string, string>,
  body: string,
) {
  const response = await network.fetch(url, {
    method: "POST",
    headers,
    body,
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT),
  });
  let size = 0;
  const chunks: Uint8Array[] = [];
  if (response.body) {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_RESPONSE) throw new Error("Google response too large");
      chunks.push(chunk);
    }
  }
  return {
    status: response.status,
    body: size ? JSON.parse(Buffer.concat(chunks).toString()) : null,
  };
}

const accountSchema = z.object({
  type: z.literal("service_account"),
  project_id: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
  client_email: z
    .string()
    .max(254)
    .regex(/^[a-z0-9.-]+@[a-z0-9.-]+\.gserviceaccount\.com$/),
  private_key_id: z
    .string()
    .regex(/^[a-f0-9]{1,64}$/)
    .optional(),
  private_key: z.string(),
});

const fcmErrors = (body: { error?: { details?: unknown } } | null) =>
  Array.isArray(body?.error?.details)
    ? (body.error.details as Record<string, string>[])
        .filter(
          (d) =>
            d?.["@type"] ===
            "type.googleapis.com/google.firebase.fcm.v1.FcmError",
        )
        .map((d) => d.errorCode)
    : [];

/** One OAuth token cache for a Firebase service account. */
export function fcmTransport(network: Network, json: string) {
  // Deliberately ignore token_uri, auth_uri, etc. in service account files.
  const account = accountSchema.parse(JSON.parse(json));
  const key = createPrivateKey(account.private_key);
  if (
    key.asymmetricKeyType !== "rsa" ||
    (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048
  )
    throw new Error("Expected an RSA key");
  const endpoint = `https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`;
  async function exchange() {
    const iat = seconds();
    const assertion = jwt(key, "RS256", account.private_key_id, {
      iss: account.client_email,
      aud: OAUTH,
      iat,
      exp: iat + 3600,
      scope: "https://www.googleapis.com/auth/firebase.messaging",
    });
    const { status, body } = await postGoogle(
      network,
      OAUTH,
      { "Content-Type": "application/x-www-form-urlencoded" },
      new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }).toString(),
    );
    if (
      status !== 200 ||
      typeof body?.access_token !== "string" ||
      !/^[A-Za-z0-9._~+/-]+=*$/.test(body.access_token) ||
      !Number.isSafeInteger(body.expires_in) ||
      body.expires_in <= 0
    )
      throw new Error("OAuth exchange failed");
    return {
      token: body.access_token as string,
      expires: iat + Math.min(body.expires_in, 3600),
    };
  }
  let cached: Awaited<ReturnType<typeof exchange>> | undefined;
  let pending: ReturnType<typeof exchange> | undefined;
  async function accessToken() {
    if (cached && cached.expires > seconds() + 60) return cached;
    pending ??= exchange().finally(() => {
      pending = undefined;
    });
    return (cached = await pending);
  }
  return {
    projectId: account.project_id,
    async post(message: object, current: () => boolean): Promise<Outcome> {
      const payload = JSON.stringify({ message });
      for (let attempt = 0; attempt < 2; attempt++) {
        const auth = await accessToken();
        if (!current()) return "skipped";
        const { status, body } = await postGoogle(
          network,
          endpoint,
          {
            "Content-Type": "application/json",
            Authorization: `Bearer ${auth.token}`,
          },
          payload,
        );
        if (status === 401) {
          if (cached === auth) cached = undefined;
          continue;
        }
        const errors = fcmErrors(body);
        // SENDER_ID_MISMATCH: the token belongs to another Firebase project.
        if (
          (status === 404 && errors.includes("UNREGISTERED")) ||
          (status === 403 && errors.includes("SENDER_ID_MISMATCH"))
        )
          return "unregistered";
        return status === 200 ? "sent" : "failed";
      }
      return "failed";
    },
  };
}

function fcm(network: Network, packageName: string, json: string): Provider {
  const transport = fcmTransport(network, json);
  const run = bounded();
  return {
    scope: `android:${transport.projectId}:${packageName}`,
    target: { packageName },
    async send(token, message, current) {
      // Data-only: the Android service verifies the active origin and user
      // before displaying a local alert, including when backgrounded.
      const outcome = await run(current, (current) =>
        transport.post(
          {
            token,
            data:
              "plain" in message
                ? message.plain
                : encryptedFcmData(message.encrypted),
            android: {
              priority: "HIGH",
              ttl: "0s",
              restrictedPackageName: packageName,
            },
          },
          current,
        ),
      );
      if (outcome === "unregistered") return "unregistered";
    },
  };
}

export function apnsSettings(env: Record<string, string | undefined>) {
  const {
    PUSH_APNS_TEAM_ID: team,
    PUSH_APNS_KEY_ID: kid,
    PUSH_APNS_BUNDLE_ID: topic,
    PUSH_APNS_ENVIRONMENT: mode,
    PUSH_APNS_PRIVATE_KEY: pem,
  } = env;
  if (!team && !kid && !topic && !mode && !pem) return;
  if (
    !team ||
    !/^[A-Z0-9]{10}$/.test(team) ||
    !kid ||
    !/^[A-Z0-9]{10}$/.test(kid) ||
    !topic ||
    topic.length > 255 ||
    !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(topic) ||
    (mode !== "production" && mode !== "sandbox") ||
    !pem
  )
    throw new Error("Incomplete or invalid PUSH_APNS settings");
  return { team, kid, topic, environment: mode as ApnsEnvironment, pem };
}

export function fcmSettings(env: Record<string, string | undefined>) {
  const { PUSH_FCM_PACKAGE_NAME: pkg, PUSH_FCM_SERVICE_ACCOUNT_JSON: json } =
    env;
  if (!pkg && !json) return;
  if (
    !pkg ||
    pkg.length > 255 ||
    !/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/.test(pkg) ||
    !json
  )
    throw new Error("Incomplete or invalid PUSH_FCM settings");
  return { packageName: pkg, json };
}

/** Direct delivery with this server's own APNs key and Firebase account. */
export function providers(
  env: Record<string, string | undefined>,
  network: Network = { connect, fetch },
) {
  let ios: Provider | undefined;
  let android: Provider | undefined;
  const apple = apnsSettings(env);
  if (apple) {
    try {
      ios = apns(
        network,
        apple.team,
        apple.kid,
        apple.topic,
        apple.environment,
        apple.pem,
      );
    } catch {
      throw new Error("Incomplete or invalid PUSH_APNS settings");
    }
  }
  const google = fcmSettings(env);
  if (google) {
    try {
      android = fcm(network, google.packageName, google.json);
    } catch {
      throw new Error("Incomplete or invalid PUSH_FCM settings");
    }
  }
  return { ios, android };
}

// ---- The push relay ----

export const DEFAULT_RELAY_URL = "https://push.omnichat.fyi";

export interface RelayTransport {
  url: string;
  serverKey: string; // this server's Ed25519 public key, base64url
  scope: string;
  send(
    registration: string,
    push: EncryptedPush,
    current: () => boolean,
  ): Promise<"unregistered" | void>;
}

/**
 * Sends encrypted pushes through the relay that holds the official apps'
 * APNs key and Firebase account. The request is signed with this server's
 * key; the relay accepts it only for registrations that phones sealed for
 * that key.
 */
export function relayTransport(
  network: Network,
  url: string,
  key: SigningKey,
): RelayTransport {
  const run = bounded();
  return {
    url,
    serverKey: key.publicKey,
    scope: `relay:${url}:${key.publicKey}`,
    async send(registration, push, current) {
      const status = await run(current, async (current) => {
        if (!current()) return;
        const body = JSON.stringify({
          registration,
          class: push.class,
          key: push.key,
          payload: push.payload,
        });
        const timestamp = seconds();
        const response = await network.fetch(`${url}/v1/push`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Omnichat-Push-Timestamp": String(timestamp),
            "Omnichat-Push-Signature": signRequest(key, timestamp, body),
          },
          body,
          redirect: "error",
          signal: AbortSignal.timeout(TIMEOUT * 2),
        });
        await response.body?.cancel();
        return response.status;
      });
      // 410: the phone's token is gone; 403: the registration expired, and
      // the app seals a new one the next time it opens.
      if (status === 410 || status === 403) return "unregistered";
    },
  };
}

export function relaySettings(
  env: Record<string, string | undefined>,
  production: boolean,
) {
  const enabled = env.PUSH_RELAY_ENABLED ?? "true";
  if (enabled !== "true" && enabled !== "false")
    throw new Error("PUSH_RELAY_ENABLED must be true or false");
  if (enabled === "false") return;
  const url = env.PUSH_RELAY_URL || DEFAULT_RELAY_URL;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("PUSH_RELAY_URL must be an exact origin");
  }
  if (
    parsed.origin !== url ||
    !["http:", "https:"].includes(parsed.protocol) ||
    (production && parsed.protocol !== "https:")
  )
    throw new Error(
      "PUSH_RELAY_URL must be an exact origin, using HTTPS in production",
    );
  return { url };
}

export interface PushConfig {
  ios?: Provider;
  android?: Provider;
  relay?: RelayTransport;
}

export function pushConfig(
  env: Record<string, string | undefined>,
  options: { secret?: string; production?: boolean; network?: Network } = {},
): PushConfig {
  const network = options.network ?? { connect, fetch };
  const direct = providers(env, network);
  const relay = relaySettings(env, options.production ?? false);
  return {
    ...direct,
    relay:
      relay && options.secret
        ? relayTransport(network, relay.url, serverSigningKey(options.secret))
        : undefined,
  };
}
