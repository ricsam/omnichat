import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import {
  decryptPayload,
  encryptPayload,
  fromBase64url,
  openRegistration,
  sealRegistration,
  serverSigningKey,
  signRequest,
  type Registration,
} from "../../backend/push-crypto";
import type { Outcome } from "../../backend/push-providers";
import { loadPushConfig, notifyDevices } from "../../backend/push";
import {
  createRelay,
  relayOptions,
  type RelayOptions,
} from "../../backend/relay/relay";
import type { Message } from "../../shared/types";
import { channel, fixture, login, request, user } from "./helpers";
import {
  TEST_APP_SECRET,
  TEST_CONTENT_KEY,
  testRelayKey,
} from "./push-vectors";

const APP = "io.github.ricsam.omnichat";
const relayKey = testRelayKey();
const signing = serverSigningKey(TEST_APP_SECRET);
const START = 1_765_800_000_000;

function setup(overrides: Partial<RelayOptions> = {}) {
  let clock = START;
  const apns: {
    token: string;
    request: { headers: object; payload: object };
  }[] = [];
  const fcm: object[] = [];
  const outcomes: { apns: Outcome; fcm: Outcome } = {
    apns: "sent",
    fcm: "sent",
  };
  const relay = createRelay({
    keys: [relayKey],
    apns: {
      topic: APP,
      environment: "production",
      async post(token, request, current) {
        if (!current()) return "skipped";
        apns.push({ token, request });
        return outcomes.apns;
      },
    },
    fcm: {
      packageName: APP,
      async post(message, current) {
        if (!current()) return "skipped";
        fcm.push(message);
        return outcomes.fcm;
      },
    },
    maxAgeDays: 60,
    limits: { alerts: 3, calls: 2, cancels: 2, server: 100 },
    now: () => clock,
    ...overrides,
  });
  return {
    relay,
    apns,
    fcm,
    outcomes,
    advance: (ms: number) => {
      clock += ms;
    },
    now: () => clock,
  };
}

const ios = (overrides: Partial<Registration> = {}): Registration => ({
  v: 1,
  app: APP,
  platform: "ios",
  environment: "production",
  token: "a1".repeat(32),
  voipToken: "b2".repeat(32),
  server: signing.publicKey,
  iat: START / 1000 - 60,
  ...overrides,
});
const android = (overrides: Partial<Registration> = {}): Registration => ({
  v: 1,
  app: APP,
  platform: "android",
  token: "fake-fcm-registration:APA91b_test-token",
  server: signing.publicKey,
  iat: START / 1000 - 60,
  ...overrides,
});

const body = (
  claims: Registration,
  cls = "alert",
  fields = { kind: "message" },
) => ({
  registration: sealRegistration(relayKey, claims),
  class: cls,
  key: TEST_CONTENT_KEY.id,
  payload: encryptPayload(TEST_CONTENT_KEY, fields),
});

function post(
  payload: object | string,
  options: {
    timestamp?: number;
    key?: typeof signing;
    signature?: string;
  } = {},
) {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload);
  const timestamp = options.timestamp ?? START / 1000;
  return new Request("https://push.example.test/v1/push", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Omnichat-Push-Timestamp": String(timestamp),
      "Omnichat-Push-Signature":
        options.signature ??
        signRequest(options.key ?? signing, timestamp, text),
    },
    body: text,
  });
}

test("the relay builds the APNs envelopes itself and picks the VoIP token for calls", async () => {
  const { relay, apns } = setup();
  for (const cls of ["alert", "call", "cancel"]) {
    const sent = body(ios(), cls);
    const response = await relay.fetch(post(sent));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  }
  expect(apns.map(({ token }) => token)).toEqual([
    "a1".repeat(32),
    "b2".repeat(32),
    "a1".repeat(32),
  ]);
  expect(apns.map(({ request }) => request.headers)).toEqual([
    { "apns-topic": APP, "apns-push-type": "alert" },
    {
      "apns-topic": `${APP}.voip`,
      "apns-push-type": "voip",
      "apns-priority": "10",
    },
    { "apns-topic": APP, "apns-push-type": "background", "apns-priority": "5" },
  ]);
  const [alert, call, cancel] = apns.map(
    ({ request }) => request.payload as Record<string, unknown>,
  );
  expect(alert.aps).toEqual({
    alert: { title: "Omnichat", body: "New notification" },
    sound: "default",
    "mutable-content": 1,
  });
  expect(call.aps).toEqual({});
  expect(cancel.aps).toEqual({ "content-available": 1 });
  for (const payload of [alert, call, cancel]) {
    expect(Object.keys(payload).sort()).toEqual(["aps", "e", "k"]);
    expect(decryptPayload(TEST_CONTENT_KEY, payload.e as string)).toEqual({
      kind: "message",
    });
  }
});

test("Android pushes are data-only FCM messages restricted to the app", async () => {
  const { relay, fcm } = setup();
  const sent = body(android(), "call");
  expect((await relay.fetch(post(sent))).status).toBe(200);
  expect(fcm).toEqual([
    {
      token: "fake-fcm-registration:APA91b_test-token",
      data: { c: "call", k: TEST_CONTENT_KEY.id, e: sent.payload },
      android: { priority: "HIGH", ttl: "0s", restrictedPackageName: APP },
    },
  ]);
});

test("unsigned, mis-signed, stale, malformed, replayed and expired requests are refused", async () => {
  const { relay, apns } = setup();
  const valid = body(ios());
  const other = serverSigningKey("another-test-secret-0123456789012345678");
  const statuses = async (requests: Request[]) =>
    Promise.all(requests.map(async (r) => (await relay.fetch(r)).status));
  expect(
    await statuses([
      post(valid, { signature: "" }),
      post(valid, { key: other }),
      post(valid, { timestamp: START / 1000 - 301 }),
      post(valid, { timestamp: START / 1000 + 301 }),
      post({ ...valid, extra: true }),
      post({ ...valid, class: "silent" }),
      post({
        ...valid,
        registration: `other.${valid.registration.split(".")[1]}`,
      }),
      post({ ...valid, registration: `test.${"A".repeat(200)}` }),
      post({ ...valid, registration: valid.registration.slice(0, -2) + "AA" }),
      post(body(ios({ iat: START / 1000 - 61 * 86_400 }))),
      post(body(ios({ iat: START / 1000 + 2 * 86_400 }))),
      post(body(ios({ server: other.publicKey }))),
      post(body(ios({ app: "org.example.other" }))),
      post(body(ios({ environment: "sandbox" }))),
      post(body(ios({ voipToken: undefined }), "call")),
      post("x".repeat(9000)),
      post("{"),
    ]),
  ).toEqual([
    401, 401, 401, 401, 400, 400, 410, 410, 410, 403, 400, 401, 410, 410, 400,
    413, 400,
  ]);
  expect(apns).toHaveLength(0);
  // The same signed request twice is a replay; a new one goes through.
  const signed = post(valid);
  const again = post(valid);
  expect((await relay.fetch(signed)).status).toBe(200);
  expect((await relay.fetch(again)).status).toBe(409);
  expect((await relay.fetch(post(body(ios())))).status).toBe(200);
  // A phone whose clock runs an hour fast still gets its notifications.
  const fast = ios({ token: "e5".repeat(32), iat: START / 1000 + 3600 });
  expect((await relay.fetch(post(body(fast)))).status).toBe(200);
  expect(
    (await relay.fetch(new Request("https://push.example.test/v1/push")))
      .status,
  ).toBe(405);
});

test("provider outcomes map to statuses the server acts on", async () => {
  const { relay, outcomes } = setup({
    limits: { alerts: 100, calls: 100, cancels: 100, server: 100 },
  });
  for (const [outcome, status] of [
    ["unregistered", 410],
    ["failed", 502],
    ["skipped", 503],
    ["sent", 200],
  ] as const) {
    outcomes.apns = outcome;
    expect((await relay.fetch(post(body(ios())))).status).toBe(status);
  }
  // A network error talking to APNs is a failed delivery, not a relay error.
  const broken = setup({
    apns: {
      topic: APP,
      environment: "production",
      post: async () => {
        throw new Error("connection reset");
      },
    },
  });
  expect((await broken.relay.fetch(post(body(ios())))).status).toBe(502);
  expect(broken.relay.counts).toEqual({ "provider-error": 1 });
  const { relay: iosOnly } = setup({ fcm: undefined });
  expect((await iosOnly.fetch(post(body(android())))).status).toBe(503);
});

test("rate limits apply per phone and class, and per server", async () => {
  const { relay, advance } = setup();
  const statuses: number[] = [];
  for (let i = 0; i < 4; i++)
    statuses.push((await relay.fetch(post(body(ios())))).status);
  // Calls have their own budget; another phone is unaffected.
  statuses.push((await relay.fetch(post(body(ios(), "call")))).status);
  statuses.push(
    (await relay.fetch(post(body(ios({ token: "c3".repeat(32) }))))).status,
  );
  advance(60_000);
  statuses.push(
    (await relay.fetch(post(body(ios()), { timestamp: START / 1000 + 60 })))
      .status,
  );
  expect(statuses).toEqual([200, 200, 200, 429, 200, 200, 200]);
  const busy = setup({
    limits: { alerts: 100, calls: 100, cancels: 100, server: 2 },
  });
  const results: number[] = [];
  for (let i = 0; i < 3; i++)
    results.push(
      (await busy.relay.fetch(post(body(ios({ token: `${i}d`.repeat(32) })))))
        .status,
    );
  expect(results).toEqual([200, 200, 429]);
});

test("the relay publishes its public keys and apps, and nothing else", async () => {
  const { relay } = setup();
  const keys = await (
    await relay.fetch(new Request("https://push.example.test/v1/keys"))
  ).json();
  expect(keys).toEqual({
    keys: [{ id: "test", publicKey: relayKey.publicKey.toString("base64url") }],
    ios: { app: APP, environment: "production" },
    android: { app: APP },
  });
  expect(
    await (
      await relay.fetch(new Request("https://push.example.test/healthz"))
    ).text(),
  ).toBe("ok\n");
  expect(
    (await relay.fetch(new Request("https://push.example.test/v1/other")))
      .status,
  ).toBe(404);
});

// Written by the apps' own tests (mobile/ios, mobile/android): registrations
// they sealed with their HPKE implementations for the test relay key.
for (const platform of ["ios", "android"]) {
  const path = new URL(
    `../fixtures/push-sealed-${platform}.json`,
    import.meta.url,
  ).pathname;
  test.skipIf(!existsSync(path))(
    `registrations sealed by the ${platform} app open here`,
    () => {
      const fixture = JSON.parse(readFileSync(path, "utf8")) as {
        registrations: { claims: object; sealed: string }[];
      };
      expect(fixture.registrations.length).toBeGreaterThan(0);
      for (const { claims, sealed } of fixture.registrations)
        expect(
          openRegistration(new Map([[relayKey.id, relayKey]]), sealed),
        ).toEqual(claims);
    },
  );
}

test("relayOptions reads keys and provider credentials from the environment", () => {
  const pem = (key: { export: Function }) =>
    key.export({ type: "pkcs8", format: "pem" }).toString() as string;
  const relayPem = pem(
    generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey,
  );
  const apnsPem = pem(
    generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey,
  );
  const apple = {
    PUSH_APNS_TEAM_ID: "TEAM123456",
    PUSH_APNS_KEY_ID: "KEY1234567",
    PUSH_APNS_ENVIRONMENT: "production",
    PUSH_APNS_BUNDLE_ID: APP,
    PUSH_APNS_PRIVATE_KEY: apnsPem,
  };
  const unexpected = (): never => {
    throw new Error("Unexpected transport");
  };
  const network = { connect: unexpected, fetch: unexpected };
  const options = relayOptions(
    { RELAY_HPKE_KEY_ID: "2", RELAY_HPKE_PRIVATE_KEY: relayPem, ...apple },
    network,
  );
  expect(options.keys.map((key) => key.id)).toEqual(["2"]);
  expect(options.apns).toMatchObject({ topic: APP, environment: "production" });
  expect(options.fcm).toBeUndefined();
  expect(options.maxAgeDays).toBe(60);
  expect(options.limits).toEqual({
    alerts: 60,
    calls: 10,
    cancels: 30,
    server: 6000,
  });
  for (const bad of [
    apple,
    { RELAY_HPKE_KEY_ID: "2", ...apple },
    { RELAY_HPKE_KEY_ID: "2", RELAY_HPKE_PRIVATE_KEY: relayPem },
    {
      RELAY_HPKE_KEY_ID: "2",
      RELAY_HPKE_PRIVATE_KEY: relayPem,
      RELAY_HPKE_PREVIOUS_KEY_ID: "2",
      RELAY_HPKE_PREVIOUS_PRIVATE_KEY: relayPem,
      ...apple,
    },
    {
      RELAY_HPKE_KEY_ID: "2",
      RELAY_HPKE_PRIVATE_KEY: relayPem,
      RELAY_DEVICE_ALERTS_PER_MINUTE: "0",
      ...apple,
    },
  ])
    expect(() => relayOptions(bad, network)).toThrow();
});

// ---- A server delivering through the relay ----

async function relayed() {
  const relay = setup();
  const network = {
    connect: (): never => {
      throw new Error("Unexpected transport");
    },
    fetch: (url: string, init: RequestInit) => {
      expect(url).toBe("https://push.example.test/v1/push");
      // The relay signs with the real clock; let it see the same time.
      relay.advance(Date.now() - relay.now());
      return relay.relay.fetch(new Request(url, init));
    },
  };
  const f = await fixture({
    push: loadPushConfig(
      { PUSH_RELAY_URL: "https://push.example.test" },
      { secret: TEST_APP_SECRET, network },
    ),
  });
  return { ...relay, f };
}

const delivered = async (sent: unknown[], count: number) => {
  for (let i = 0; i < 400 && sent.length < count; i++) await Bun.sleep(5);
  await Bun.sleep(25);
  expect(sent).toHaveLength(count);
};

test("a server sends encrypted notifications with sender and text through the relay", async () => {
  const { f, apns, outcomes } = await relayed();
  const { runtime } = f;
  try {
    const config = await (await request(runtime, "/api/config")).json();
    expect(config.push.relay).toEqual({
      url: "https://push.example.test",
      serverKey: signing.publicKey,
    });
    const admin = await login(runtime);
    const alice = await user(runtime, admin, "alice");
    const cookie = await login(runtime, alice.email);
    const room = await channel(runtime, admin, {
      name: "shipping",
      memberIds: [alice.id],
    });
    const token = "a1".repeat(32);
    const registration = {
      platform: "ios",
      relay: sealRegistration(
        relayKey,
        ios({ iat: Math.floor(Date.now() / 1000) }),
      ),
      tokenHash: new Bun.CryptoHasher("sha256").update(token).digest("hex"),
      rings: true,
      key: {
        id: TEST_CONTENT_KEY.id,
        secret: TEST_CONTENT_KEY.secret.toString("base64url"),
      },
    };
    for (const bad of [
      { ...registration, key: undefined },
      { ...registration, tokenHash: "x" },
      { ...registration, relay: "garbage" },
      { ...registration, token },
      { ...registration, key: { ...registration.key, secret: "short" } },
    ])
      expect(
        (
          await request(runtime, "/api/push/device", {
            method: "PUT",
            cookie,
            body: bad,
          })
        ).status,
      ).toBe(400);
    expect(
      (
        await request(runtime, "/api/push/device", {
          method: "PUT",
          cookie,
          body: registration,
        })
      ).status,
    ).toBe(200);
    const [row] = runtime.store.db
      .query<{ via: string; rings: number; encrypted: string }, []>(
        "SELECT via,rings,encrypted FROM push_devices",
      )
      .all();
    expect(row).toMatchObject({ via: "relay", rings: 1 });
    expect(row.encrypted).not.toContain(registration.relay.slice(5, 40));

    const response = await request(
      runtime,
      `/api/conversations/${room.id}/messages`,
      {
        method: "POST",
        cookie: admin,
        body: { markdown: `**Ship** it, @[alice](mention:${alice.id})?` },
      },
    );
    const message: Message = (await response.json()).message;
    await delivered(apns, 1);
    const payload = apns[0].request.payload as { k: string; e: string };
    expect(payload.k).toBe(TEST_CONTENT_KEY.id);
    expect(decryptPayload(TEST_CONTENT_KEY, payload.e)).toEqual({
      v: "1",
      server: runtime.config.appUrl,
      userId: alice.id,
      conversationId: room.id,
      messageId: message.id,
      kind: "mention",
      title: "#shipping",
      body: "Administrator: Ship it, @alice?",
      sentAt: expect.stringMatching(/^\d{13}$/),
    });
    // The relay never saw anything readable.
    expect(JSON.stringify(apns)).not.toContain("Ship");

    // A token Apple no longer knows removes the registration.
    outcomes.apns = "unregistered";
    await request(runtime, `/api/conversations/${room.id}/messages`, {
      method: "POST",
      cookie: admin,
      body: { markdown: "Again" },
    });
    for (let i = 0; i < 400; i++) {
      if (!runtime.store.db.query("SELECT 1 FROM push_devices").get()) break;
      await Bun.sleep(5);
    }
    expect(
      runtime.store.db.query("SELECT 1 FROM push_devices").get(),
    ).toBeNull();
    // Opting out by token hash works without the sealed registration.
    expect(
      (
        await request(runtime, "/api/push/device", {
          method: "PUT",
          cookie,
          body: registration,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await request(runtime, "/api/push/device", {
          method: "DELETE",
          cookie,
          body: { platform: "ios", tokenHash: registration.tokenHash },
        })
      ).status,
    ).toBe(200);
    expect(
      runtime.store.db.query("SELECT 1 FROM push_devices").get(),
    ).toBeNull();
  } finally {
    f.cleanup();
  }
});

test("direct message huddles ring through the relay with the caller's name", async () => {
  const { f, fcm } = await relayed();
  const { runtime } = f;
  try {
    const admin = await login(runtime);
    const bob = await user(runtime, admin, "bob");
    const carol = await user(runtime, admin, "carol");
    const cookie = await login(runtime, bob.email);
    const token = "fake-fcm-registration:APA91b_bob";
    await request(runtime, "/api/push/device", {
      method: "PUT",
      cookie,
      body: {
        platform: "android",
        relay: sealRegistration(
          relayKey,
          android({ token, iat: Math.floor(Date.now() / 1000) }),
        ),
        tokenHash: new Bun.CryptoHasher("sha256").update(token).digest("hex"),
        rings: true,
        key: {
          id: TEST_CONTENT_KEY.id,
          secret: TEST_CONTENT_KEY.secret.toString("base64url"),
        },
      },
    });
    const dm = await (
      await request(runtime, "/api/dms", {
        method: "POST",
        cookie: admin,
        body: { userIds: [bob.id, carol.id] },
      })
    ).json();
    const conversationId: string = dm.conversation.id;
    // A new huddle's notice, as the huddle code posts it once LiveKit
    // confirms the first connection.
    const notice = {
      id: crypto.randomUUID(),
      conversationId,
      author: { ...f.admin, name: "Administrator" },
      markdown: "",
      attachments: [],
      reactions: [],
      mentionIds: [],
      pinned: false,
      replyCount: 0,
      huddle: true,
      huddleState: {
        startedAt: new Date().toISOString(),
        endedAt: null,
        participantIds: [f.admin.id],
        activeIds: [f.admin.id],
        declinedIds: [],
      },
      createdAt: new Date().toISOString(),
      editedAt: null,
    } as unknown as Message;
    await notifyDevices(runtime.store, notice, [bob.id, carol.id]);
    await delivered(fcm, 1);
    const data = (fcm[0] as { data: { c: string; k: string; e: string } }).data;
    expect(data.c).toBe("call");
    // Others in the conversation, in the order clients list them.
    const others = runtime.store
      .memberIds(conversationId)
      .filter((id) => id !== bob.id)
      .map((id) => (id === carol.id ? "carol" : "Administrator"))
      .join(", ");
    expect(decryptPayload(TEST_CONTENT_KEY, data.e)).toMatchObject({
      kind: "ring",
      userId: bob.id,
      conversationId,
      title: others,
      body: "Administrator started a huddle",
      caller: `Huddle with ${others}`,
    });
    expect(fromBase64url(data.e).length).toBeGreaterThan(256);
  } finally {
    f.cleanup();
  }
});

test("with the relay turned off, servers refuse relay registrations", async () => {
  const f = await fixture({
    push: loadPushConfig(
      { PUSH_RELAY_ENABLED: "false" },
      { secret: TEST_APP_SECRET },
    ),
  });
  try {
    const cookie = await login(f.runtime);
    expect(
      (await (await request(f.runtime, "/api/config")).json()).push.relay,
    ).toBeUndefined();
    const response = await request(f.runtime, "/api/push/device", {
      method: "PUT",
      cookie,
      body: {
        platform: "ios",
        relay: sealRegistration(relayKey, ios()),
        tokenHash: "0".repeat(64),
        key: { id: "k", secret: TEST_CONTENT_KEY.secret.toString("base64url") },
      },
    });
    expect(response.status).toBe(503);
    expect(() => loadPushConfig({ PUSH_RELAY_ENABLED: "yes" })).toThrow();
    expect(() =>
      loadPushConfig(
        { PUSH_RELAY_URL: "https://relay.test/path" },
        { secret: TEST_APP_SECRET },
      ),
    ).toThrow();
    expect(() =>
      loadPushConfig(
        { PUSH_RELAY_URL: "http://relay.test" },
        { secret: TEST_APP_SECRET, production: true },
      ),
    ).toThrow();
  } finally {
    f.cleanup();
  }
});
