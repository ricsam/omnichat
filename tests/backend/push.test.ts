import { expect, test } from "bun:test";
import { generateKeyPairSync, verify, type KeyObject } from "node:crypto";
import {
  connect,
  createServer,
  type ClientHttp2Session,
  type IncomingHttpHeaders,
} from "node:http2";
import { loadPushConfig, notifyDevices } from "../../backend/push";
import {
  providers,
  type Network,
  type PushData,
} from "../../backend/push-providers";
import { decryptPayload, serverSigningKey } from "../../backend/push-crypto";
import { TEST_CONTENT_KEY } from "./push-vectors";
import { decrypt, digest } from "../../backend/security";
import type { Message } from "../../shared/types";
import {
  channel,
  fixture,
  login,
  request,
  user,
  type Runtime,
} from "./helpers";

// Generate throwaway keys in memory. All sends use an injected transport;
// even the HTTP/2 wire test connects only to its own loopback listener.
const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = (key: KeyObject) =>
  key.export({ type: "pkcs8", format: "pem" }).toString();
const apple = {
  PUSH_APNS_TEAM_ID: "TEAM123456",
  PUSH_APNS_KEY_ID: "KEY1234567",
  PUSH_APNS_ENVIRONMENT: "sandbox",
  PUSH_APNS_BUNDLE_ID: "org.example.chat",
  PUSH_APNS_PRIVATE_KEY: pem(ec.privateKey).replaceAll("\n", "\\n"),
};
const account = {
  type: "service_account",
  client_email: "sender@sample-push.iam.gserviceaccount.com",
  project_id: "sample-push",
  private_key_id: "a".repeat(40),
  private_key: pem(rsa.privateKey),
  token_uri: "https://untrusted.invalid/token",
};
const google = {
  PUSH_FCM_PACKAGE_NAME: "org.example.chat",
  PUSH_FCM_SERVICE_ACCOUNT_JSON: JSON.stringify(account),
};
const ios = { platform: "ios", token: "12ab".repeat(16) };
const android = {
  platform: "android",
  token: "fake_client-123:token-123456789",
};
const data: PushData = {
  server: "https://chat.example.test:8443",
  userId: crypto.randomUUID(),
  messageId: crypto.randomUUID(),
  conversationId: crypto.randomUUID(),
  kind: "mention",
};
const oauth = "https://oauth2.googleapis.com/token";
const access = () =>
  Response.json({ access_token: "test-only", expires_in: 3600 });
const unexpected = (): never => {
  throw new Error("Unexpected transport");
};
const fcmConfig = (fetch: Network["fetch"]) =>
  providers(google, { fetch, connect: unexpected });

function checkSignature(jwt: string, key: KeyObject) {
  const [header, claims, signature] = jwt.split(".");
  expect(
    verify(
      "sha256",
      Buffer.from(`${header}.${claims}`),
      { key, dsaEncoding: "ieee-p1363" },
      Buffer.from(signature, "base64url"),
    ),
  ).toBe(true);
  return {
    header: JSON.parse(Buffer.from(header, "base64url").toString()),
    claims: JSON.parse(Buffer.from(claims, "base64url").toString()),
  };
}

test("push is independently opt-in and rejects partial, unsafe and mismatched provider credentials", () => {
  expect(loadPushConfig({})).toEqual({ ios: undefined, android: undefined });
  expect(loadPushConfig(apple).android).toBeUndefined();
  expect(loadPushConfig(google).ios).toBeUndefined();
  for (const bad of [
    { PUSH_APNS_KEY_ID: "KEY1234567" },
    { ...apple, PUSH_APNS_ENVIRONMENT: "https://other.invalid" },
    { ...apple, PUSH_APNS_BUNDLE_ID: "bad\r\nAuthorization: test" },
    { ...apple, PUSH_APNS_PRIVATE_KEY: pem(rsa.privateKey) },
    { ...google, PUSH_FCM_SERVICE_ACCOUNT_JSON: "not-json" },
    { ...google, PUSH_FCM_PACKAGE_NAME: "" },
    {
      ...google,
      PUSH_FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({
        ...account,
        private_key: pem(ec.privateKey),
      }),
    },
    {
      ...google,
      PUSH_FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({
        ...account,
        project_id: "../other-project",
      }),
    },
  ])
    expect(() => loadPushConfig(bad)).toThrow(
      /^Incomplete or invalid PUSH_(APNS|FCM) settings$/,
    );
});

test("APNs HTTP/2 uses pinned authorities, a cached ES256 signature and generic alerts", async () => {
  const requests: { headers: IncomingHttpHeaders; body: string }[] = [];
  const sessions: ClientHttp2Session[] = [];
  const server = createServer((stream, response) => {
    let body = "";
    stream.on("data", (chunk) => {
      body += chunk;
    });
    stream.on("end", () => {
      requests.push({ headers: stream.headers, body });
      const expired = requests.length === 2;
      response.statusCode = expired ? 410 : 200;
      response.end(expired ? JSON.stringify({ reason: "Unregistered" }) : "");
    });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("No mock listener");
    const network: Network = {
      connect(authority, options) {
        expect(authority).toBe("https://api.sandbox.push.apple.com");
        expect(options.rejectUnauthorized).toBe(true);
        expect(options.servername).toBe("api.sandbox.push.apple.com");
        const local = connect(`http://127.0.0.1:${addr.port}`);
        sessions.push(local);
        return local;
      },
      fetch: unexpected,
    };
    const sender = providers(apple, network).ios!;
    await sender.send(ios.token, { plain: data }, () => true);
    expect(await sender.send(ios.token, { plain: data }, () => true)).toBe(
      "unregistered",
    );
    await sender.send(ios.token, { plain: data }, () => false);
    expect(sessions).toHaveLength(1);
    expect(requests).toHaveLength(2);
    const { headers, body } = requests[0];
    expect(headers[":path"]).toBe(`/3/device/${ios.token}`);
    expect(headers["apns-topic"]).toBe(apple.PUSH_APNS_BUNDLE_ID);
    expect(headers["apns-push-type"]).toBe("alert");
    expect(headers["apns-expiration"]).toBe("0");
    expect(headers.authorization).toBe(requests[1].headers.authorization);
    const { header, claims } = checkSignature(
      headers.authorization!.replace(/^bearer /, ""),
      ec.publicKey,
    );
    expect(header).toMatchObject({ alg: "ES256", kid: apple.PUSH_APNS_KEY_ID });
    expect(claims).toEqual({
      iss: apple.PUSH_APNS_TEAM_ID,
      iat: expect.any(Number),
    });
    expect(JSON.parse(body)).toEqual({
      aps: {
        alert: { title: "Omnichat", body: "New message" },
        sound: "default",
      },
      ...data,
    });
  } finally {
    for (const session of sessions) session.destroy();
    server.close();
  }
});

test("APNs rings iPhones through PushKit and stops them with a background push", async () => {
  const requests: { headers: IncomingHttpHeaders; body: string }[] = [];
  const sessions: ClientHttp2Session[] = [];
  const server = createServer((stream, response) => {
    let body = "";
    stream.on("data", (chunk) => {
      body += chunk;
    });
    stream.on("end", () => {
      requests.push({ headers: stream.headers, body });
      response.end("");
    });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("No mock listener");
    const sender = providers(apple, {
      connect() {
        const local = connect(`http://127.0.0.1:${addr.port}`);
        sessions.push(local);
        return local;
      },
      fetch: unexpected,
    }).ios!;
    for (const kind of ["ring", "ring-stop", "huddle"] as const)
      await sender.send(ios.token, { plain: { ...data, kind } }, () => true);
    expect(
      requests.map(({ headers }) => [
        headers["apns-topic"],
        headers["apns-push-type"],
        headers["apns-priority"],
        headers["apns-expiration"],
      ]),
    ).toEqual([
      ["org.example.chat.voip", "voip", "10", "0"],
      ["org.example.chat", "background", "5", "0"],
      ["org.example.chat", "alert", undefined, "0"],
    ]);
    expect(requests.map(({ body }) => JSON.parse(body))).toEqual([
      { aps: {}, ...data, kind: "ring" },
      { aps: { "content-available": 1 }, ...data, kind: "ring-stop" },
      {
        aps: {
          alert: { title: "Omnichat", body: "Huddle started" },
          sound: "default",
        },
        ...data,
        kind: "huddle",
      },
    ]);
  } finally {
    for (const session of sessions) session.destroy();
    server.close();
  }
});

test("FCM v1 shares one signed OAuth exchange, ignores service-account URLs and refreshes on 401", async () => {
  const tokens: string[] = [];
  const sent: string[] = [];
  const sender = fcmConfig(async (url, init) => {
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.method).toBe("POST");
    if (url === oauth) {
      const params = new URLSearchParams(String(init.body));
      expect(params.get("grant_type")).toBe(
        "urn:ietf:params:oauth:grant-type:jwt-bearer",
      );
      const assertion = params.get("assertion")!;
      tokens.push(assertion);
      const { header, claims } = checkSignature(assertion, rsa.publicKey);
      expect(header).toMatchObject({
        alg: "RS256",
        kid: account.private_key_id,
      });
      expect(claims).toMatchObject({
        aud: oauth,
        iss: account.client_email,
        scope: "https://www.googleapis.com/auth/firebase.messaging",
      });
      expect(claims.exp - claims.iat).toBe(3600);
      return Response.json({
        access_token: `access-${tokens.length}`,
        expires_in: 3600,
      });
    }
    expect(url).toBe(
      "https://fcm.googleapis.com/v1/projects/sample-push/messages:send",
    );
    expect(JSON.parse(String(init.body))).toEqual({
      message: {
        token: android.token,
        data,
        android: {
          priority: "HIGH",
          ttl: "0s",
          restrictedPackageName: google.PUSH_FCM_PACKAGE_NAME,
        },
      },
    });
    sent.push(new Headers(init.headers).get("authorization")!);
    return Response.json({}, { status: sent.length === 3 ? 401 : 200 });
  }).android!;
  const send = () => sender.send(android.token, { plain: data }, () => true);
  await Promise.all([send(), send()]);
  expect(tokens).toHaveLength(1);
  await send();
  expect(tokens).toHaveLength(2);
  expect(sent).toEqual([
    "Bearer access-1",
    "Bearer access-1",
    "Bearer access-1",
    "Bearer access-2",
  ]);
});

const path = "/api/push/device";
const device = (
  runtime: Runtime,
  cookie: string,
  body: unknown,
  method = "PUT",
) => request(runtime, path, { cookie, method, body });
const rows = (runtime: Runtime) =>
  runtime.store.db
    .query<
      {
        encrypted: string;
        token_hash: string;
        rings: number;
        voip_hash: string | null;
      },
      []
    >("SELECT * FROM push_devices")
    .all();

test("registration requires a valid session, exact origin, enabled provider and strict token body", async () => {
  const f = await fixture();
  const { runtime } = f;
  try {
    const cookie = await login(runtime);
    // The relay is on by default; it doesn't take raw tokens.
    expect((await (await request(runtime, "/api/config")).json()).push).toEqual(
      {
        ios: false,
        android: false,
        rings: true,
        encrypted: true,
        relay: {
          url: "https://push.omnichat.fyi",
          serverKey: serverSigningKey(f.config.secret).publicKey,
        },
      },
    );
    expect((await device(runtime, "", ios)).status).toBe(401);
    expect(
      (
        await request(runtime, path, {
          method: "PUT",
          cookie,
          body: ios,
          origin: null,
        })
      ).status,
    ).toBe(403);
    expect((await device(runtime, cookie, ios)).status).toBe(503);
    runtime.config.push = providers(
      { ...apple, ...google },
      { fetch: unexpected, connect: unexpected },
    );
    const config = await (await request(runtime, "/api/config")).json();
    expect(config.push).toEqual({
      ios: true,
      android: true,
      rings: true,
      encrypted: true,
      apns: { topic: "org.example.chat", environment: "sandbox" },
      fcm: { packageName: "org.example.chat" },
    });
    expect(JSON.stringify(config)).not.toContain(account.client_email);
    for (const bad of [
      { ...ios, platform: "web" },
      { ...ios, token: ios.token + "f" },
      { ...ios, token: "../" + ios.token },
      { ...android, token: "/topics/everybody" },
      { ...android, token: "a".repeat(4097) },
      { ...android, userId: f.admin.id },
      { ...ios, endpoint: "https://other.invalid" },
      { ...ios, voipToken: "../" + ios.token },
      { ...ios, rings: true },
      { ...android, voipToken: ios.token },
      { ...android, rings: "yes" },
    ])
      expect((await device(runtime, cookie, bad)).status).toBe(400);
    expect(rows(runtime)).toHaveLength(0);
    expect(
      await (
        await device(runtime, cookie, {
          ...ios,
          token: ios.token.toUpperCase(),
        })
      ).json(),
    ).toEqual({ ok: true });
    const [row] = rows(runtime);
    expect(JSON.stringify(row)).not.toContain(ios.token);
    expect(row.token_hash).toBe(digest(ios.token));
    expect(JSON.parse(decrypt(f.config, row.encrypted)).token).toBe(ios.token);
    expect(row).toMatchObject({ rings: 0, voip_hash: null });
    // A PushKit token makes the iPhone ring for direct message huddles.
    const voipToken = "34CD".repeat(16);
    await device(runtime, cookie, { ...ios, voipToken });
    const [ringing] = rows(runtime);
    expect(ringing).toMatchObject({
      rings: 1,
      voip_hash: digest(`voip:${voipToken.toLowerCase()}`),
    });
    expect(JSON.parse(decrypt(f.config, ringing.encrypted))).toMatchObject({
      token: ios.token,
      voipToken: voipToken.toLowerCase(),
    });
    expect(JSON.stringify(ringing)).not.toContain(voipToken.toLowerCase());
    runtime.config.push = loadPushConfig({});
    expect((await device(runtime, cookie, ios, "DELETE")).status).toBe(200);
    expect(rows(runtime)).toHaveLength(0);
  } finally {
    f.cleanup();
  }
});

async function conversation(runtime: Runtime) {
  const admin = await login(runtime);
  const alice = await user(runtime, admin, "alice");
  const cookie = await login(runtime, alice.email);
  const room = await channel(runtime, admin, {
    private: true,
    memberIds: [alice.id],
  });
  const response = await request(
    runtime,
    `/api/conversations/${room.id}/messages`,
    {
      method: "POST",
      cookie: admin,
      body: { markdown: `Secret @[Alice](mention:${alice.id})` },
    },
  );
  const message: Message = (await response.json()).message;
  return { admin, alice, cookie, message };
}

test("refresh, rotation, account switch, logout and expiry cannot leak old notifications", async () => {
  const sent: unknown[] = [];
  const push = fcmConfig(async (url, init) => {
    if (url === oauth) return access();
    sent.push(JSON.parse(String(init.body)).message);
    return Response.json({});
  });
  const f = await fixture({
    push,
    appUrl: data.server,
    name: "Private workspace",
  });
  const { runtime } = f;
  const { store } = runtime;
  try {
    const { admin, alice, cookie, message } = await conversation(runtime);
    const refresh = { ...android, token: android.token + "new" };
    const send = () =>
      notifyDevices(store, message, [f.admin.id, alice.id, alice.id]);
    await device(runtime, cookie, android);
    await device(runtime, cookie, refresh);
    await device(runtime, cookie, android, "DELETE");
    await device(runtime, admin, refresh, "DELETE");
    expect(rows(runtime)).toHaveLength(1);
    await send();
    expect(sent).toEqual([
      {
        token: refresh.token,
        data: {
          server: data.server,
          userId: alice.id,
          kind: "mention",
          conversationId: message.conversationId,
          messageId: message.id,
        },
        android: {
          priority: "HIGH",
          ttl: "0s",
          restrictedPackageName: google.PUSH_FCM_PACKAGE_NAME,
        },
      },
    ]);
    runtime.config.appUrl = "https://restored.example.test";
    await send();
    runtime.config.appUrl = data.server;
    await device(runtime, admin, refresh);
    await device(runtime, cookie, refresh, "DELETE");
    expect(rows(runtime)).toHaveLength(1);
    await send(); // Only the sender now owns the device.
    await request(runtime, "/api/auth/logout", {
      method: "POST",
      cookie: admin,
    });
    expect(rows(runtime)).toHaveLength(0);
    await device(runtime, cookie, refresh);
    store.db
      .query("UPDATE sessions SET expires_at=0 WHERE user_id=?")
      .run(alice.id);
    await send();
    store.prune();
    expect(rows(runtime)).toHaveLength(0);
    expect(sent).toHaveLength(1);
  } finally {
    f.cleanup();
  }
});

test("delayed OAuth honors opt-out; permanent failures revoke only the exact attempted registration", async () => {
  const pending = Promise.withResolvers<Response>();
  let attempts = 0;
  let beforeFailure = async () => {};
  const push = fcmConfig(async (url) => {
    if (url === oauth) return pending.promise;
    attempts++;
    await beforeFailure();
    return Response.json(
      {
        error: {
          details: [
            {
              "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
              errorCode: "UNREGISTERED",
            },
          ],
        },
      },
      { status: 404 },
    );
  });
  const f = await fixture({ push });
  const { runtime } = f;
  try {
    const { alice, cookie, message } = await conversation(runtime);
    const send = () => notifyDevices(runtime.store, message, [alice.id]);
    await device(runtime, cookie, android);
    const delayed = send();
    await device(runtime, cookie, android, "DELETE");
    pending.resolve(access());
    await delayed;
    expect(attempts).toBe(0);
    await device(runtime, cookie, android);
    beforeFailure = async () => {
      await device(runtime, cookie, android);
    };
    await send();
    expect(rows(runtime)).toHaveLength(1);
    beforeFailure = async () => {};
    await send();
    expect(attempts).toBe(2);
    expect(rows(runtime)).toHaveLength(0);
  } finally {
    f.cleanup();
  }
});

test("failed deliveries are isolated and transient or ambiguous errors retain registrations", async () => {
  const attempts: PushData[] = [];
  const push = fcmConfig(async (url, init) => {
    if (url === oauth) return access();
    const message = JSON.parse(String(init.body)).message;
    attempts.push(message.data);
    if (message.token === android.token) throw new Error("mock network error");
    return Response.json({ error: { status: "NOT_FOUND" } }, { status: 404 });
  });
  const f = await fixture({ push });
  const { runtime } = f;
  const { store } = runtime;
  try {
    const { alice, cookie, message } = await conversation(runtime);
    await device(runtime, cookie, android);
    await device(runtime, await login(runtime, alice.email), {
      ...android,
      token: android.token + "2",
    });
    const send = () =>
      notifyDevices(store, { ...message, huddle: true }, [alice.id]);
    await send();
    expect(attempts.map(({ kind }) => kind)).toEqual(["huddle", "huddle"]);
    expect(rows(runtime)).toHaveLength(2);
    store.db.query("UPDATE members SET muted=1 WHERE user_id=?").run(alice.id);
    await send();
    store.db.query("UPDATE members SET muted=0 WHERE user_id=?").run(alice.id);
    store.db
      .query("INSERT INTO do_not_disturb(user_id,until_ms) VALUES(?,?)")
      .run(alice.id, Date.now() + 60_000);
    await send();
    store.db.query("DELETE FROM do_not_disturb WHERE user_id=?").run(alice.id);
    store.db.query("DELETE FROM members WHERE user_id=?").run(alice.id);
    await send();
    expect(attempts).toHaveLength(2);
    store.revokeSessions(alice.id);
    expect(rows(runtime)).toHaveLength(0);
  } finally {
    f.cleanup();
  }
});

test("thread-only replies push only to the thread's participants and mentioned members", async () => {
  const sent: { token: string; messageId: string; threadRootId?: string }[] =
    [];
  const push = fcmConfig(async (url, init) => {
    if (url === oauth) return access();
    const { token, data } = JSON.parse(String(init.body)).message;
    sent.push({
      token,
      messageId: data.messageId,
      threadRootId: data.threadRootId,
    });
    return Response.json({});
  });
  const f = await fixture({ push });
  const { runtime } = f;
  try {
    const admin = await login(runtime);
    const alice = await user(runtime, admin, "alice");
    const bob = await user(runtime, admin, "bob");
    const room = await channel(runtime, admin, {
      memberIds: [alice.id, bob.id],
    });
    const aliceCookie = await login(runtime, alice.email);
    const tokens = { alice: android.token + "a", bob: android.token + "b" };
    await device(runtime, aliceCookie, { ...android, token: tokens.alice });
    await device(runtime, await login(runtime, bob.email), {
      ...android,
      token: tokens.bob,
    });
    const post = async (cookie: string, body: object) => {
      const response = await request(
        runtime,
        `/api/conversations/${room.id}/messages`,
        { method: "POST", cookie, body },
      );
      expect(response.status).toBe(201);
      return (await response.json()).message as Message;
    };
    const delivered = async (count: number) => {
      for (let i = 0; i < 400 && sent.length < count; i++) await Bun.sleep(5);
      await Bun.sleep(25); // Leave time for an unexpected extra delivery.
      expect(sent).toHaveLength(count);
    };
    const to = (message: Message) =>
      sent
        .filter(({ messageId }) => messageId === message.id)
        .map(({ token }) => token)
        .sort();
    const root = await post(aliceCookie, { markdown: "Question" });
    await delivered(1);
    const answer = await post(admin, {
      markdown: "Answer for the thread",
      replyToId: root.id,
      threadOnly: true,
    });
    const ping = await post(admin, {
      markdown: `Thread note for @[bob](mention:${bob.id})`,
      replyToId: root.id,
      threadOnly: true,
    });
    const shared = await post(admin, {
      markdown: "Also in the channel",
      replyToId: root.id,
    });
    await delivered(6);
    expect(to(root)).toEqual([tokens.bob]);
    expect(to(answer)).toEqual([tokens.alice]);
    expect(to(ping)).toEqual([tokens.alice, tokens.bob].sort());
    expect(to(shared)).toEqual([tokens.alice, tokens.bob].sort());
    // A tap on a thread-only reply opens its thread; others open the room.
    const roots = (message: Message) => [
      ...new Set(
        sent
          .filter(({ messageId }) => messageId === message.id)
          .map(({ threadRootId }) => threadRootId),
      ),
    ];
    expect(roots(answer)).toEqual([root.id]);
    expect(roots(ping)).toEqual([root.id]);
    expect(roots(shared)).toEqual([undefined]);
    expect(roots(root)).toEqual([undefined]);
  } finally {
    f.cleanup();
  }
});

test("direct delivery encrypts for registrations with a content key", async () => {
  const sent: { token: string; data: Record<string, string> }[] = [];
  let status = 200;
  let error: string | undefined;
  const push = fcmConfig(async (url, init) => {
    if (url === oauth) return access();
    const { token, data } = JSON.parse(String(init.body)).message;
    sent.push({ token, data });
    return Response.json(
      error
        ? {
            error: {
              details: [
                {
                  "@type":
                    "type.googleapis.com/google.firebase.fcm.v1.FcmError",
                  errorCode: error,
                },
              ],
            },
          }
        : {},
      { status },
    );
  });
  const f = await fixture({ push, appUrl: data.server });
  const { runtime } = f;
  try {
    const { alice, cookie, message } = await conversation(runtime);
    const key = {
      id: TEST_CONTENT_KEY.id,
      secret: TEST_CONTENT_KEY.secret.toString("base64url"),
    };
    expect((await device(runtime, cookie, { ...android, key })).status).toBe(
      200,
    );
    expect(
      (
        await device(runtime, cookie, {
          ...android,
          key: { ...key, id: "bad id" },
        })
      ).status,
    ).toBe(400);
    await notifyDevices(runtime.store, message, [alice.id]);
    expect(sent).toHaveLength(1);
    expect(Object.keys(sent[0].data).sort()).toEqual(["c", "e", "k"]);
    expect(sent[0].data.c).toBe("alert");
    expect(decryptPayload(TEST_CONTENT_KEY, sent[0].data.e)).toMatchObject({
      server: data.server,
      userId: alice.id,
      kind: "mention",
      conversationId: message.conversationId,
      messageId: message.id,
      body: "Administrator: Secret @Alice",
    });
    // A token from another Firebase project can never be reached: forget it.
    status = 403;
    error = "SENDER_ID_MISMATCH";
    await notifyDevices(runtime.store, message, [alice.id]);
    expect(rows(runtime)).toHaveLength(0);
  } finally {
    f.cleanup();
  }
});
