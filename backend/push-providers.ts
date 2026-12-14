import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import {
  connect,
  sensitiveHeaders,
  type ClientHttp2Session,
  type SecureClientSessionOptions,
} from "node:http2";
import { z } from "zod";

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

export interface Provider {
  scope: string;
  send(
    token: string,
    data: PushData,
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
function bounded(provider: Provider): Provider {
  const waiting: Array<() => void> = [];
  let busy = 0;
  return {
    scope: provider.scope,
    async send(token, data, current) {
      if (waiting.length >= 256) return;
      const deadline = Date.now() + 15_000;
      if (busy === 8) await new Promise<void>((ready) => waiting.push(ready));
      else busy++;
      try {
        if (Date.now() < deadline) {
          return await provider.send(
            token,
            data,
            () => Date.now() < deadline && current(),
          );
        }
      } finally {
        const next = waiting.shift();
        if (next) next();
        else busy--;
      }
    },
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

// A ring is a PushKit VoIP push to the device's VoIP token, which the app
// must report to CallKit at once. Apple asks not to cancel calls with more
// VoIP pushes: the app checks the huddle itself while it rings, and a silent
// background push to its regular token is only a hint to stop early.
function apnsRequest(topic: string, data: PushData) {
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

async function postApns(
  client: ClientHttp2Session,
  topic: string,
  bearer: string,
  token: string,
  data: PushData,
) {
  const { headers, payload } = apnsRequest(topic, data);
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

function apns(
  network: Network,
  team: string,
  kid: string,
  topic: string,
  environment: string,
  pem: string,
): Provider {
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
  return bounded({
    scope: `ios:${team}:${topic}:${environment}`,
    async send(token, data, current) {
      const client = await open();
      if (!current()) return;
      // APNs discourages refreshing more often than every 20 minutes, and
      // rejects tokens older than an hour. Reuse the token across requests.
      const iat = seconds();
      if (!auth || iat - auth.iat >= 3000) {
        auth = { token: jwt(key, "ES256", kid, { iss: team, iat }), iat };
      }
      const used = auth;
      const { status, reason } = await postApns(
        client,
        topic,
        used.token,
        token,
        data,
      );
      if (
        (status === 410 && reason === "Unregistered") ||
        (status === 400 && reason === "BadDeviceToken")
      )
        return "unregistered";
      if (status === 403 && reason === "ExpiredProviderToken" && auth === used)
        auth = undefined;
    },
  });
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

function fcm(network: Network, packageName: string, json: string): Provider {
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
  return bounded({
    scope: `android:${account.project_id}:${packageName}`,
    async send(token, data, current) {
      // Data-only: the Android service verifies the active origin and user
      // before displaying a local alert, including when backgrounded.
      const android = {
        priority: "HIGH",
        ttl: "0s",
        restrictedPackageName: packageName,
      };
      const payload = JSON.stringify({ message: { token, data, android } });
      for (let attempt = 0; attempt < 2; attempt++) {
        const auth = await accessToken();
        if (!current()) return;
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
        if (
          status === 404 &&
          Array.isArray(body?.error?.details) &&
          body.error.details.some(
            (d: Record<string, string>) =>
              d?.["@type"] ===
                "type.googleapis.com/google.firebase.fcm.v1.FcmError" &&
              d.errorCode === "UNREGISTERED",
          )
        )
          return "unregistered";
        return;
      }
    },
  });
}

export function providers(
  env: Record<string, string | undefined>,
  network: Network = { connect, fetch },
) {
  const {
    PUSH_APNS_TEAM_ID: team,
    PUSH_APNS_KEY_ID: kid,
    PUSH_APNS_BUNDLE_ID: topic,
    PUSH_APNS_ENVIRONMENT: mode,
    PUSH_APNS_PRIVATE_KEY: pem,
    PUSH_FCM_PACKAGE_NAME: pkg,
    PUSH_FCM_SERVICE_ACCOUNT_JSON: json,
  } = env;
  let ios: Provider | undefined;
  let android: Provider | undefined;
  if (team || kid || topic || mode || pem) {
    try {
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
        throw new Error();
      ios = apns(network, team, kid, topic, mode, pem);
    } catch {
      throw new Error("Incomplete or invalid PUSH_APNS settings");
    }
  }
  if (pkg || json) {
    try {
      if (
        !pkg ||
        pkg.length > 255 ||
        !/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/.test(pkg) ||
        !json
      )
        throw new Error();
      android = fcm(network, pkg, json);
    } catch {
      throw new Error("Incomplete or invalid PUSH_FCM settings");
    }
  }
  return { ios, android };
}
