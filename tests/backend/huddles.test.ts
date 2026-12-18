import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { Config } from "../../backend/config";
import { huddleSchema } from "../../backend/huddles";
import type { Provider, PushData } from "../../backend/push-providers";
import type { Message } from "../../shared/types";
import { fixture, login, request, type Runtime, user } from "./helpers";

// A stand-in for LiveKit RoomService: tests set which rooms exist and who is in them.
function fakeLiveKit() {
  const state = {
    rooms: new Map<string, string>(),
    participants: [] as { identity: string; state?: string }[],
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const method = new URL(req.url).pathname.split("/").at(-1);
      if (method === "ListRooms")
        return Response.json({
          rooms: [...state.rooms].map(([name, sid]) => ({ name, sid })),
        });
      if (method === "ListParticipants") {
        const { room } = await req.json();
        if (!state.rooms.has(room))
          return Response.json(
            { code: "not_found", msg: "requested room does not exist" },
            { status: 404 },
          );
        return Response.json({
          participants: state.participants.map((p, i) => ({
            identity: p.identity,
            state: p.state ?? "ACTIVE",
            joinedAtMs: String(i + 1),
          })),
        });
      }
      return new Response(null, { status: 404 });
    },
  });
  return { state, server };
}

async function setup(overrides: Partial<Config> = {}) {
  const livekit = fakeLiveKit();
  const f = await fixture({
    livekit: {
      url: "wss://calls.example.test",
      internalUrl: livekit.server.url.origin,
      apiKey: "test",
      apiSecret: "test-only-livekit-secret-with-enough-length",
    },
    ...overrides,
  });
  f.runtime.huddles.leaveDelayMs = 0;
  f.runtime.huddles.graceMs = 0;
  const cookie = await login(f.runtime);
  const alice = await user(f.runtime, cookie, "alice");
  const bob = await user(f.runtime, cookie, "bob");
  const outsider = await user(f.runtime, cookie, "carol");
  const cookies = {
    admin: cookie,
    alice: await login(f.runtime, alice.email),
    bob: await login(f.runtime, bob.email),
    outsider: await login(f.runtime, outsider.email),
  };
  return {
    ...f,
    livekit,
    alice,
    bob,
    cookies,
    cleanup() {
      livekit.server.stop(true);
      f.cleanup();
    },
  };
}

async function dm(runtime: Runtime, cookie: string, userIds: string[]) {
  const response = await request(runtime, "/api/dms", {
    method: "POST",
    cookie,
    body: { userIds },
  });
  return (await response.json()).conversation as { id: string };
}

async function history(runtime: Runtime, cookie: string, room: string) {
  const response = await request(
    runtime,
    `/api/conversations/${room}/messages`,
    { cookie },
  );
  return (await response.json()).messages as Message[];
}

async function eventually<T>(read: () => Promise<T>, check: (v: T) => boolean) {
  let value = await read();
  for (let n = 0; n < 100 && !check(value); n++) {
    await Bun.sleep(20);
    value = await read();
  }
  return value;
}

test("a huddle closes once everyone has left and remembers who joined", async () => {
  const t = await setup();
  try {
    const { runtime, livekit, cookies, admin, alice } = t;
    const { id } = await dm(runtime, cookies.admin, [alice.id]);
    const call = (cookie: string, action: "connected" | "left") =>
      request(runtime, `/api/conversations/${id}/call/${action}`, {
        method: "POST",
        cookie,
      });
    const token = await (
      await request(runtime, `/api/conversations/${id}/call`, {
        method: "POST",
        cookie: cookies.admin,
      })
    ).json();
    livekit.state.rooms.set(token.room, "RM_1");
    livekit.state.participants = [{ identity: admin.id }];
    const first = await call(cookies.admin, "connected");
    expect(first.status).toBe(200);
    const { message } = await first.json();
    expect(message).toMatchObject({
      huddle: true,
      author: { id: admin.id },
      huddleState: {
        endedAt: null,
        participantIds: [admin.id],
        activeIds: [admin.id],
        declinedIds: [],
      },
    });
    livekit.state.participants.push({ identity: alice.id });
    const joined = await (await call(cookies.alice, "connected")).json();
    expect(joined.message.id).toBe(message.id);
    expect(joined.message.huddleState.activeIds).toEqual([admin.id, alice.id]);

    // Alice leaves: the huddle stays live with the admin.
    livekit.state.participants = [{ identity: admin.id }];
    expect((await call(cookies.alice, "left")).status).toBe(200);
    const [stillLive] = await eventually(
      () => history(runtime, cookies.alice, id),
      ([m]) => m.huddleState?.activeIds.length === 1,
    );
    expect(stillLive.huddleState).toMatchObject({
      endedAt: null,
      participantIds: [admin.id, alice.id],
      activeIds: [admin.id],
    });

    // The last person leaves. LiveKit keeps the empty room for a while.
    livekit.state.participants = [];
    expect((await call(cookies.admin, "left")).status).toBe(200);
    const [ended] = await eventually(
      () => history(runtime, cookies.alice, id),
      ([m]) => m.huddleState?.endedAt !== null,
    );
    expect(ended.huddleState).toMatchObject({
      participantIds: [admin.id, alice.id],
      activeIds: [],
    });
    expect(Date.parse(ended.huddleState!.endedAt!)).toBeGreaterThanOrEqual(
      Date.parse(ended.huddleState!.startedAt),
    );

    // Joining again after it ended starts a new huddle, even in the same room.
    livekit.state.participants = [{ identity: alice.id }];
    const again = await (await call(cookies.alice, "connected")).json();
    expect(again.message.id).not.toBe(message.id);
    expect(again.message.huddleState).toMatchObject({
      endedAt: null,
      participantIds: [alice.id],
      activeIds: [alice.id],
    });
    expect(await history(runtime, cookies.admin, id)).toHaveLength(2);

    // A crashed browser sends no hint: the sweep notices LiveKit closed the room.
    livekit.state.rooms.clear();
    livekit.state.participants = [];
    await runtime.huddles.sweep();
    const [, closed] = await history(runtime, cookies.admin, id);
    expect(closed.huddleState?.endedAt).not.toBeNull();

    // A new LiveKit room is a new huddle with its own notice.
    livekit.state.rooms.set(token.room, "RM_2");
    livekit.state.participants = [{ identity: alice.id }];
    const next = await (await call(cookies.alice, "connected")).json();
    expect(next.message.id).not.toBe(again.message.id);
    expect(next.message.author.id).toBe(alice.id);
    const notices = await history(runtime, cookies.admin, id);
    expect(notices.map((m) => m.huddleState?.endedAt === null)).toEqual([
      false,
      false,
      true,
    ]);
    // Only members may report leaving; a hint never ends a huddle by itself.
    expect((await call(cookies.outsider, "left")).status).toBe(404);
    await call(cookies.alice, "left");
    await Bun.sleep(50);
    await runtime.huddles.check(id);
    expect(
      (await history(runtime, cookies.admin, id))[2].huddleState,
    ).toMatchObject({ endedAt: null, activeIds: [alice.id] });
  } finally {
    t.cleanup();
  }
});

test("an empty room must stay empty for the grace period before its huddle ends", async () => {
  const t = await setup();
  try {
    const { runtime, livekit, cookies, admin, alice } = t;
    const { id } = await dm(runtime, cookies.admin, [alice.id]);
    livekit.state.rooms.set(`omnichat-${id}`, "RM_1");
    livekit.state.participants = [{ identity: admin.id }];
    await request(runtime, `/api/conversations/${id}/call/connected`, {
      method: "POST",
      cookie: cookies.admin,
    });
    runtime.huddles.graceMs = 60_000;
    // A reconnect briefly empties the room.
    livekit.state.participants = [];
    await runtime.huddles.check(id);
    await runtime.huddles.check(id);
    expect(
      (await history(runtime, cookies.admin, id))[0].huddleState,
    ).toMatchObject({ endedAt: null, activeIds: [admin.id] });
    livekit.state.participants = [{ identity: admin.id, state: "JOINING" }];
    await runtime.huddles.check(id);
    // The rejoin reset the timer: the room has to be seen empty again.
    livekit.state.participants = [];
    await runtime.huddles.check(id);
    expect(
      (await history(runtime, cookies.admin, id))[0].huddleState?.endedAt,
    ).toBeNull();
    runtime.huddles.graceMs = 0;
    await runtime.huddles.check(id);
    expect(
      (await history(runtime, cookies.admin, id))[0].huddleState?.endedAt,
    ).not.toBeNull();
  } finally {
    t.cleanup();
  }
});

test("members can decline a live huddle, and everyone sees who did", async () => {
  const t = await setup();
  try {
    const { runtime, livekit, cookies, admin, alice, bob } = t;
    const { id } = await dm(runtime, cookies.admin, [alice.id, bob.id]);
    livekit.state.rooms.set(`omnichat-${id}`, "RM_1");
    livekit.state.participants = [{ identity: admin.id }];
    const { message } = await (
      await request(runtime, `/api/conversations/${id}/call/connected`, {
        method: "POST",
        cookie: cookies.admin,
      })
    ).json();
    const decline = (cookie: string, messageId = message.id) =>
      request(runtime, `/api/messages/${messageId}/huddle/decline`, {
        method: "POST",
        cookie,
      });
    const events = (
      await request(runtime, "/api/events", { cookie: cookies.admin })
    ).body!.getReader();
    const next = async () =>
      JSON.parse(
        new TextDecoder()
          .decode((await events.read()).value)
          .slice("data: ".length),
      );
    try {
      await next(); // ready
      const declined = await decline(cookies.alice);
      expect(declined.status).toBe(200);
      expect((await declined.json()).message.huddleState).toMatchObject({
        endedAt: null,
        activeIds: [admin.id],
        declinedIds: [alice.id],
      });
      expect(await next()).toMatchObject({
        type: "message.updated",
        message: { id: message.id, huddleState: { declinedIds: [alice.id] } },
      });
      // Declining twice changes nothing; strangers and ordinary messages are refused.
      expect((await decline(cookies.alice)).status).toBe(200);
      expect((await decline(cookies.outsider)).status).toBe(404);
      const plain = await (
        await request(runtime, `/api/conversations/${id}/messages`, {
          method: "POST",
          cookie: cookies.alice,
          body: { markdown: "Not a huddle" },
        })
      ).json();
      expect((await decline(cookies.alice, plain.message.id)).status).toBe(404);
      // Joining after declining counts as answering.
      livekit.state.participants.push({ identity: alice.id });
      await runtime.huddles.check(id);
      const [notice] = await history(runtime, cookies.bob, id);
      expect(notice.huddleState).toMatchObject({
        participantIds: [admin.id, alice.id],
        declinedIds: [],
      });
      // Someone in the huddle cannot decline it.
      expect((await decline(cookies.admin)).status).toBe(200);
      expect(
        (await history(runtime, cookies.bob, id))[0].huddleState?.declinedIds,
      ).toEqual([]);
      // Once it has ended, declining is accepted but not recorded.
      livekit.state.rooms.clear();
      await runtime.huddles.sweep();
      expect((await decline(cookies.bob)).status).toBe(200);
      expect(
        (await history(runtime, cookies.bob, id))[0].huddleState,
      ).toMatchObject({ activeIds: [], declinedIds: [] });
    } finally {
      await events.cancel();
    }
  } finally {
    t.cleanup();
  }
});

// Records what would reach APNs and FCM, after the same consent checks.
function fakePush() {
  const sent: (PushData & { platform: string; token: string })[] = [];
  const provider = (platform: "ios" | "android"): Provider => ({
    scope: `${platform}:test`,
    target:
      platform === "ios"
        ? { topic: "org.example.chat", environment: "sandbox" }
        : { packageName: "org.example.chat" },
    async send(token, message, current) {
      if (current() && "plain" in message)
        sent.push({ ...message.plain, platform, token });
    },
  });
  return { sent, push: { ios: provider("ios"), android: provider("android") } };
}

test("direct message huddles ring phones until each member joins or declines, or the huddle ends", async () => {
  const pushes = fakePush();
  const t = await setup({ push: pushes.push });
  try {
    const { runtime, livekit, cookies, admin, alice, bob } = t;
    const sent = async (count: number) => {
      for (let i = 0; i < 200 && pushes.sent.length < count; i++)
        await Bun.sleep(5);
      await Bun.sleep(25); // Leave time for an unexpected extra push.
      expect(pushes.sent).toHaveLength(count);
      return pushes.sent
        .splice(0)
        .map(({ platform, token, userId, kind, messageId }) => ({
          platform,
          token,
          userId,
          kind,
          messageId,
        }))
        .sort((a, b) => a.token.localeCompare(b.token));
    };
    const register = (cookie: string, body: object) =>
      request(runtime, "/api/push/device", { method: "PUT", cookie, body });
    // Alice's phone rings. Her older app only shows a notification. Bob's
    // iPhone rings through PushKit and stops through its regular token.
    const tokens = {
      alice: "alice_rings-123456789",
      aliceOld: "alice_older-123456789",
      bob: "b0".repeat(32),
      bobVoip: "b1".repeat(32),
    };
    for (const [cookie, body] of [
      [
        cookies.alice,
        { platform: "android", token: tokens.alice, rings: true },
      ],
      [
        await login(runtime, alice.email),
        { platform: "android", token: tokens.aliceOld },
      ],
      [
        cookies.bob,
        { platform: "ios", token: tokens.bob, voipToken: tokens.bobVoip },
      ],
    ] as const)
      expect((await register(cookie, body)).status).toBe(200);
    const start = async (id: string) => {
      livekit.state.rooms.set(`omnichat-${id}`, `RM_${id}`);
      livekit.state.participants = [{ identity: admin.id }];
      const response = await request(
        runtime,
        `/api/conversations/${id}/call/connected`,
        { method: "POST", cookie: cookies.admin },
      );
      return (await response.json()).message as Message;
    };

    const group = await dm(runtime, cookies.admin, [alice.id, bob.id]);
    const notice = await start(group.id);
    const ring = { messageId: notice.id };
    expect(await sent(3)).toEqual([
      {
        ...ring,
        platform: "android",
        token: tokens.aliceOld,
        userId: alice.id,
        kind: "huddle",
      },
      {
        ...ring,
        platform: "android",
        token: tokens.alice,
        userId: alice.id,
        kind: "ring",
      },
      {
        ...ring,
        platform: "ios",
        token: tokens.bobVoip,
        userId: bob.id,
        kind: "ring",
      },
    ]);
    // Bob joins from his browser, so only his phone stops ringing.
    livekit.state.participants.push({ identity: bob.id });
    await runtime.huddles.check(group.id);
    expect(await sent(1)).toEqual([
      {
        ...ring,
        platform: "ios",
        token: tokens.bob,
        userId: bob.id,
        kind: "ring-stop",
      },
    ]);
    // Alice declines, even after muting the conversation meanwhile.
    await request(runtime, `/api/conversations/${group.id}/mute`, {
      method: "PUT",
      cookie: cookies.alice,
      body: { muted: true },
    });
    await request(runtime, `/api/messages/${notice.id}/huddle/decline`, {
      method: "POST",
      cookie: cookies.alice,
    });
    expect(await sent(1)).toEqual([
      {
        ...ring,
        platform: "android",
        token: tokens.alice,
        userId: alice.id,
        kind: "ring-stop",
      },
    ]);
    // Nobody rings any more, so the end of the huddle sends nothing.
    livekit.state.rooms.clear();
    await runtime.huddles.sweep();
    expect(await sent(0)).toEqual([]);

    // Muted Alice isn't rung; Bob's phone stops when the huddle ends.
    const second = await start(group.id);
    expect(await sent(1)).toEqual([
      {
        messageId: second.id,
        platform: "ios",
        token: tokens.bobVoip,
        userId: bob.id,
        kind: "ring",
      },
    ]);
    livekit.state.rooms.clear();
    await runtime.huddles.sweep();
    expect(await sent(1)).toEqual([
      {
        messageId: second.id,
        platform: "ios",
        token: tokens.bob,
        userId: bob.id,
        kind: "ring-stop",
      },
    ]);

    // Deleting a ringing notice stops the ring.
    const direct = await dm(runtime, cookies.admin, [alice.id]);
    const third = await start(direct.id);
    expect((await sent(2)).map((p) => p.kind)).toEqual(["huddle", "ring"]);
    await request(runtime, `/api/messages/${third.id}`, {
      method: "DELETE",
      cookie: cookies.admin,
    });
    expect(await sent(1)).toEqual([
      {
        messageId: third.id,
        platform: "android",
        token: tokens.alice,
        userId: alice.id,
        kind: "ring-stop",
      },
    ]);

    // A channel huddle notifies once and never rings.
    const room = await (
      await request(runtime, "/api/conversations", {
        method: "POST",
        cookie: cookies.admin,
        body: { name: "calls", memberIds: [alice.id, bob.id] },
      })
    ).json();
    await start(room.conversation.id);
    expect((await sent(3)).map((p) => p.kind)).toEqual([
      "huddle",
      "huddle",
      "huddle",
    ]);
    livekit.state.rooms.clear();
    await runtime.huddles.sweep();
    expect(await sent(0)).toEqual([]);
  } finally {
    t.cleanup();
  }
});

test("upgrading closes huddles from before end tracking with an unknown length", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY);
      CREATE TABLE conversations (id TEXT PRIMARY KEY);
      CREATE TABLE messages (seq INTEGER PRIMARY KEY, id TEXT UNIQUE, conversation_id TEXT, created_at TEXT);
      CREATE TABLE huddle_starts (room_sid TEXT PRIMARY KEY, message_id TEXT UNIQUE REFERENCES messages(id) ON DELETE SET NULL);
      INSERT INTO messages VALUES (1, 'notice', 'room', '2026-01-02T10:00:00.000Z');
      INSERT INTO huddle_starts VALUES ('RM_kept', 'notice'), ('RM_deleted', NULL);
    `);
    db.exec(huddleSchema);
    expect(
      db
        .query(
          "SELECT room_sid, message_id, conversation_id, started_at, ended_at FROM huddles ORDER BY room_sid",
        )
        .all(),
    ).toEqual([
      {
        room_sid: "RM_deleted",
        message_id: null,
        conversation_id: null,
        started_at: "",
        ended_at: "",
      },
      {
        room_sid: "RM_kept",
        message_id: "notice",
        conversation_id: "room",
        started_at: "2026-01-02T10:00:00.000Z",
        ended_at: "2026-01-02T10:00:00.000Z",
      },
    ]);
  } finally {
    db.close();
  }
});
