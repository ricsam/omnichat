import { expect, test } from "bun:test";
import { channel, fixture, login, request, user } from "./helpers";
import { createStore } from "../../backend/store";

test("same-room replies and per-member reactions survive reopening without copying deleted text", async () => {
  const { runtime, admin, cleanup, config } = await fixture();
  try {
    const cookie = await login(runtime);
    const alice = await user(runtime, cookie, "alice");
    const a = await login(runtime, alice.email);
    const outside = await login(
      runtime,
      (await user(runtime, cookie, "bob")).email,
    );
    const room = await channel(runtime, cookie, {
      private: true,
      memberIds: [alice.id],
    });
    const path = `/api/conversations/${room.id}/messages`;
    const post = (body: object, url = path) =>
      request(runtime, url, { cookie, method: "POST", body });
    const { message } = await (await post({ markdown: "Original 🚀" })).json();
    const alt = await channel(runtime, cookie);
    const reply = { markdown: "Noted!", replyToId: message.id };
    expect(
      (await post(reply, `/api/conversations/${alt.id}/messages`)).status,
    ).toBe(400);
    expect((await post({ ...reply, markdown: "" })).status).toBe(400);
    expect(
      (await post({ ...reply, replyToId: crypto.randomUUID() })).status,
    ).toBe(400);
    expect(
      (
        await request(runtime, path, {
          cookie: outside,
          method: "POST",
          body: reply,
        })
      ).status,
    ).toBe(404);
    const result = await (
      await request(runtime, path, { cookie: a, method: "POST", body: reply })
    ).json();
    expect(result.message.replyTo).toEqual({
      id: message.id,
      authorName: admin.name,
      excerpt: "Original 🚀",
    });
    const target = `/api/messages/${message.id}`;
    const react = (cookie: string, emoji: string, method = "PUT") =>
      request(runtime, `${target}/reactions`, {
        cookie,
        method,
        body: { emoji },
      });
    expect((await react(outside, "👍")).status).toBe(404);
    for (const bad of ["", "hello", "1", "🔥🔥", "🔥1", "🔥\n"])
      expect((await react(cookie, bad)).status).toBe(400);
    const emoji = "👩🏽‍💻";
    expect((await react(a, emoji)).status).toBe(200);
    expect((await react(a, emoji)).status).toBe(200);
    expect((await (await react(cookie, emoji)).json()).reactions).toEqual([
      { emoji, userIds: [alice.id, admin.id] },
    ]);
    expect(
      (await (await react(cookie, emoji, "DELETE")).json()).reactions,
    ).toEqual([{ emoji, userIds: [alice.id] }]);
    expect((await react(cookie, emoji, "DELETE")).status).toBe(200);
    const reopened = await createStore(config);
    try {
      expect(
        reopened.message(reopened.getMessage(message.id)!).reactions,
      ).toEqual([{ emoji, userIds: [alice.id] }]);
      expect(
        reopened.message(reopened.getMessage(result.message.id)!).replyTo
          ?.excerpt,
      ).toBe("Original 🚀");
    } finally {
      reopened.close();
    }
    const latest = async () =>
      (await (await request(runtime, path + "?limit=1", { cookie: a })).json())
        .messages[0];
    expect(
      (
        await request(runtime, target, {
          cookie,
          method: "PATCH",
          body: { markdown: "Revised" },
        })
      ).status,
    ).toBe(200);
    expect((await latest()).replyTo.excerpt).toBe("Revised");
    expect(
      (await request(runtime, target, { cookie, method: "DELETE" })).status,
    ).toBe(200);
    expect(await latest()).toMatchObject({ markdown: "Noted!", replyTo: null });
    expect(runtime.store.reactions(message.id)).toEqual([]);
    expect((await react(a, emoji)).status).toBe(404);
  } finally {
    cleanup();
  }
});

test("GIFs require opt-in and accept only IDs, never remote URLs or forged notices", async () => {
  const { runtime, config, cleanup } = await fixture();
  try {
    const cookie = await login(runtime);
    const { id } = await channel(runtime, cookie);
    const path = `/api/conversations/${id}/messages`;
    const post = (body: object) =>
      request(runtime, path, {
        cookie,
        method: "POST",
        body: { markdown: "", ...body },
      });
    const giphyId = "a123b";
    expect((await post({ giphyId })).status).toBe(400);
    config.giphyApiKey = "test-only-key";
    for (const bad of [
      "",
      "../test",
      "remote.org",
      "https://media1.giphy.com/1.gif",
      "a".repeat(65),
    ])
      expect((await post({ giphyId: bad })).status).toBe(400);
    expect((await post({ markdown: "hello", huddle: true })).status).toBe(400);
    const { message } = await (await post({ giphyId })).json();
    expect(message.giphyId).toBe(giphyId);
    const patched = await request(runtime, `/api/messages/${message.id}`, {
      cookie,
      method: "PATCH",
      body: { markdown: "" },
    });
    expect((await patched.json()).message.giphyId).toBe(giphyId);
    expect(
      (await (await post({ markdown: "Nice!", replyToId: message.id })).json())
        .message.replyTo.excerpt,
    ).toBe("GIF");
  } finally {
    cleanup();
  }
});

test("a DM gets one verified huddle start per LiveKit room, not per token or connection", async () => {
  let sid = "RM_1";
  let roomName = "";
  let participants: string[] = [];
  const service = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const method = new URL(req.url).pathname.split("/").at(-1);
      if (method === "ListRooms")
        return Response.json({ rooms: [{ name: roomName, sid }] });
      if (method === "ListParticipants")
        return Response.json({
          participants: participants.map((identity, i) => ({
            identity,
            state: "ACTIVE",
            joinedAtMs: String(i + 1),
          })),
        });
      return new Response(null, { status: 404 });
    },
  });
  const { runtime, admin, cleanup } = await fixture({
    livekit: {
      url: "wss://calls.example.test",
      internalUrl: service.url.origin,
      apiKey: "test",
      apiSecret: "test-only-livekit-secret-with-enough-length",
    },
  });
  try {
    const cookie = await login(runtime);
    const alice = await user(runtime, cookie, "alice");
    const a = await login(runtime, alice.email);
    const outside = await login(
      runtime,
      (await user(runtime, cookie, "bob")).email,
    );
    const { conversation } = await (
      await request(runtime, "/api/dms", {
        method: "POST",
        cookie,
        body: { userIds: [alice.id] },
      })
    ).json();
    const path = `/api/conversations/${conversation.id}`;
    const connect = (cookie: string) =>
      request(runtime, `${path}/call/connected`, { method: "POST", cookie });
    const history = async () =>
      (await (await request(runtime, `${path}/messages`, { cookie: a })).json())
        .messages;
    const token = await (
      await request(runtime, `${path}/call`, { method: "POST", cookie })
    ).json();
    roomName = token.room;
    expect((await connect(outside)).status).toBe(404);
    participants = [admin.id];
    expect((await connect(a)).status).toBe(409);
    expect(await history()).toEqual([]);
    participants.push(alice.id);
    const results = await Promise.all([
      connect(cookie),
      connect(a),
      connect(cookie),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    const messages = await history();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      author: { id: admin.id },
      huddle: true,
    });
    const target = `/api/messages/${messages[0].id}`;
    expect(
      (
        await request(runtime, target, {
          cookie,
          method: "PATCH",
          body: { markdown: "no" },
        })
      ).status,
    ).toBe(403);
    expect(
      (await request(runtime, target, { cookie, method: "DELETE" })).status,
    ).toBe(200);
    await connect(a);
    expect(await history()).toEqual([]);
    sid = "RM_2";
    participants = [alice.id];
    await connect(a);
    expect((await history())[0]).toMatchObject({
      author: { id: alice.id },
      huddle: true,
    });
  } finally {
    service.stop(true);
    cleanup();
  }
});
