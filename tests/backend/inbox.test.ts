import { expect, test } from "bun:test";
import { channel, fixture, login, request, user } from "./helpers";
import type { Conversation, Message } from "../../shared/types";

test("read markers, current mentions and mutes are private, monotonic and membership-scoped", async () => {
  const { runtime, cleanup } = await fixture();
  try {
    const sender = await login(runtime);
    const member = await user(runtime, sender, "Kim");
    const reader = await login(runtime, member.email);
    const outsider = await user(runtime, sender, "Sam");
    const guest = await login(runtime, outsider.email);
    const { id } = await channel(runtime, sender, { memberIds: [member.id] });
    const path = `/api/conversations/${id}`;
    const inbox = async (cookie: string) => {
      const { conversations } = await (
        await request(runtime, "/api/conversations", { cookie })
      ).json();
      return conversations.find((c: Conversation) => c.id === id);
    };
    const post = async (markdown: string, cookie = sender) =>
      request(runtime, `${path}/messages`, {
        method: "POST",
        cookie,
        body: { markdown },
      });
    const put = (url: string, body: object, cookie = reader) =>
      request(runtime, url, { method: "PUT", cookie, body });
    const mention = `@[Kim](mention:${member.id})`;
    const first = (await (await post(`Hi ${mention} ${mention}`)).json())
      .message;
    expect(first.mentionIds).toEqual([member.id]);
    const code = (
      await (await post(`\`${mention}\`\n\n\`\`\`\n${mention}\n\`\`\``)).json()
    ).message;
    expect(code.mentionIds).toEqual([]);
    expect((await post(`@[Sam](mention:${outsider.id})`)).status).toBe(400);
    expect(await inbox(reader)).toMatchObject({
      unreadCount: 2,
      mentionCount: 1,
      firstUnreadId: first.id,
      muted: false,
    });
    expect(await inbox(sender)).toMatchObject({
      unreadCount: 0,
      mentionCount: 0,
    });
    expect(await inbox(guest)).toMatchObject({
      unreadCount: 0,
      mentionCount: 0,
    });
    const edit = await request(runtime, `/api/messages/${first.id}`, {
      cookie: sender,
      method: "PATCH",
      body: { markdown: "No ping" },
    });
    expect(edit.status).toBe(200);
    expect((await inbox(reader)).mentionCount).toBe(0);
    for (const [action, body] of [
      ["mute", { muted: true }],
      ["read", { messageId: code.id }],
      ["typing", { typing: true }],
    ] as const) {
      expect((await put(`${path}/${action}`, body, guest)).status).toBe(404);
      expect((await put(`${path}/${action}`, body)).status).toBe(200);
    }
    await put(`${path}/read`, { messageId: first.id });
    expect(await inbox(reader)).toMatchObject({ unreadCount: 0, muted: true });
    expect((await inbox(sender)).muted).toBe(false);
    const other = await channel(runtime, reader);
    expect(
      (
        await put(`/api/conversations/${other.id}/read`, {
          messageId: first.id,
        })
      ).status,
    ).toBe(400);
    const until = new Date(Date.now() + 60_000).toISOString();
    const prefs = "/api/me/notifications";
    expect(await (await put(prefs, { dndUntil: until })).json()).toEqual({
      dndUntil: until,
    });
    expect(
      await (await request(runtime, prefs, { cookie: reader })).json(),
    ).toEqual({ dndUntil: until });
    expect(
      await (await request(runtime, prefs, { cookie: sender })).json(),
    ).toEqual({ dndUntil: null });
    expect((await put(prefs, { dndUntil: "invalid" })).status).toBe(400);
    expect(await (await put(prefs, { dndUntil: null })).json()).toEqual({
      dndUntil: null,
    });
    await request(runtime, `${path}/join`, { method: "POST", cookie: guest });
    expect((await inbox(guest)).unreadCount).toBe(0);
    const latest = (await (await post(mention)).json()).message;
    expect(await inbox(reader)).toMatchObject({
      firstUnreadId: latest.id,
      unreadCount: 1,
      mentionCount: 1,
    });
    await request(runtime, `/api/messages/${latest.id}`, {
      method: "DELETE",
      cookie: sender,
    });
    expect((await inbox(reader)).unreadCount).toBe(0);
  } finally {
    cleanup();
  }
});

test("bounded history jumps cover older and newer pages without crossing rooms", async () => {
  const { runtime, cleanup } = await fixture();
  try {
    const cookie = await login(runtime);
    const room = await channel(runtime, cookie);
    const path = `/api/conversations/${room.id}/messages`;
    const ids: string[] = [];
    for (let i = 0; i < 8; i++)
      ids.push(
        (
          await (
            await request(runtime, path, {
              cookie,
              method: "POST",
              body: { markdown: `msg${i}` },
            })
          ).json()
        ).message.id,
      );
    const get = async (query: string) =>
      (await request(runtime, `${path}?limit=3&${query}`, { cookie })).json();
    const window = await get(`around=${ids[3]}`);
    expect(window.messages.map((m: Message) => m.id)).toEqual(ids.slice(2, 5));
    expect(window.hasNewer && window.hasMore).toBe(true);
    const next = await get(`after=${ids[4]}`);
    expect(next.messages.map((m: Message) => m.id)).toEqual(ids.slice(5));
    expect(next.hasNewer).toBe(false);
    expect((await get(`around=${ids[0]}`)).hasMore).toBe(false);
    const elsewhere = await channel(runtime, cookie);
    for (const key of ["around", "before", "after"])
      expect(
        (
          await request(
            runtime,
            `/api/conversations/${elsewhere.id}/messages?${key}=${ids[0]}`,
            { cookie },
          )
        ).status,
      ).toBe(400);
    expect(
      (
        await request(runtime, `${path}?after=${ids[1]}&before=${ids[3]}`, {
          cookie,
        })
      ).status,
    ).toBe(400);
  } finally {
    cleanup();
  }
});

test("presence is per user across tabs; typing and read events are scoped", async () => {
  const { runtime, cleanup, admin } = await fixture();
  const streams: ReadableStreamDefaultReader<Uint8Array>[] = [];
  try {
    const a = await login(runtime);
    const teammate = await user(runtime, a, "taro");
    const outsider = await user(runtime, a, "guest");
    const b = await login(runtime, teammate.email);
    const g = await login(runtime, outsider.email);
    const room = await channel(runtime, a, {
      private: true,
      memberIds: [teammate.id],
    });
    const base = `/api/conversations/${room.id}`;
    const read = async (reader: ReadableStreamDefaultReader<Uint8Array>) =>
      JSON.parse(
        new TextDecoder().decode((await reader.read()).value).slice(6),
      );
    const open = async (cookie: string) => {
      const reader = (
        await request(runtime, "/api/events", { cookie })
      ).body!.getReader();
      streams.push(reader);
      expect((await read(reader)).type).toBe("ready");
      return reader;
    };
    const guest = await open(g);
    const bob = await open(b);
    expect(await read(guest)).toMatchObject({
      type: "presence.changed",
      userId: teammate.id,
      online: true,
    });
    const bob2 = await open(b);
    await bob2.cancel();
    expect(
      (await (await request(runtime, "/api/presence", { cookie: a })).json())
        .userIds,
    ).toContain(teammate.id);
    await request(runtime, `${base}/typing`, {
      method: "PUT",
      cookie: a,
      body: { typing: true },
    });
    expect(await read(bob)).toEqual({
      type: "typing",
      typing: true,
      conversationId: room.id,
      userId: admin.id,
    });
    await request(runtime, `${base}/mute`, {
      method: "PUT",
      cookie: b,
      body: { muted: true },
    });
    expect(await read(bob)).toEqual({ type: "inbox.changed" });
    await bob.cancel();
    expect(await read(guest)).toMatchObject({
      type: "presence.changed",
      userId: teammate.id,
      online: false,
    });
  } finally {
    for (const r of streams) await r.cancel();
    cleanup();
  }
});
