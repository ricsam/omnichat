import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createStore } from "../../backend/store";
import { threadSchema } from "../../backend/threads";
import type { Conversation, Message } from "../../shared/types";
import {
  channel,
  fixture,
  login,
  request,
  type Runtime,
  user,
} from "./helpers";

function client(runtime: Runtime, cookie: string, room: string) {
  const path = `/api/conversations/${room}/messages`;
  return {
    path,
    async post(
      markdown: string,
      replyToId?: string,
      threadOnly?: boolean,
    ): Promise<Message> {
      const response = await request(runtime, path, {
        cookie,
        method: "POST",
        body: { markdown, replyToId, threadOnly },
      });
      expect(response.status).toBe(201);
      return (await response.json()).message;
    },
    get: (id: string, query = "") =>
      request(runtime, `/api/messages/${id}/thread${query}`, { cookie }),
    async remove(id: string) {
      const response = await request(runtime, `/api/messages/${id}`, {
        cookie,
        method: "DELETE",
      });
      expect(response.status).toBe(200);
    },
  };
}

test("thread pages are member-only, rooted and chronological without changing room history", async () => {
  const { runtime, cleanup } = await fixture();
  try {
    const cookie = await login(runtime);
    const other = await login(
      runtime,
      (await user(runtime, cookie, "alice")).email,
    );
    const room = await channel(runtime, cookie, { private: true });
    const { path, post, get } = client(runtime, cookie, room.id);
    const root = await post("Topic");
    expect(await (await get(root.id)).json()).toEqual({
      root,
      messages: [],
      hasMore: false,
    });
    const first = await post("First", root.id);
    const separate = await post("Another topic");
    const unrelated = await post("Unrelated reply", separate.id);
    const nested = await post("Second", first.id);
    const third = await post("Third", root.id);
    expect(nested).toMatchObject({
      threadRootId: root.id,
      replyCount: 0,
      replyTo: { id: first.id },
    });
    const counted = { ...root, replyCount: 3 };
    expect(await (await get(nested.id, "?limit=2")).json()).toEqual({
      root: counted,
      messages: [first, nested],
      hasMore: true,
    });
    expect(
      await (await get(root.id, `?after=${nested.id}&limit=1`)).json(),
    ).toEqual({
      root: counted,
      messages: [third],
      hasMore: false,
    });
    const roomPage = await (await request(runtime, path, { cookie })).json();
    expect(roomPage.messages).toEqual([
      counted,
      first,
      { ...separate, replyCount: 1 },
      unrelated,
      nested,
      third,
    ]);

    const second = await channel(runtime, cookie);
    const publicRoot = await client(runtime, cookie, second.id).post(
      "Not joined",
    );
    for (const id of [root.id, nested.id, publicRoot.id]) {
      const target = `/api/messages/${id}/thread`;
      expect((await request(runtime, target)).status).toBe(401);
      expect((await request(runtime, target, { cookie: other })).status).toBe(
        404,
      );
    }
    for (const id of [
      "",
      crypto.randomUUID(),
      unrelated.id,
      separate.id,
      publicRoot.id,
    ])
      expect((await get(root.id, `?after=${id}`)).status).toBe(400);
    for (const limit of ["", "0", "-1", "101", "1.5", "1e1"])
      expect((await get(root.id, `?limit=${limit}`)).status).toBe(400);
  } finally {
    cleanup();
  }
});

test("deletions remove quotes, keep descendants together and broadcast the promoted root", async () => {
  const { runtime, cleanup } = await fixture();
  try {
    const cookie = await login(runtime);
    const room = await channel(runtime, cookie);
    const { post, get, remove } = client(runtime, cookie, room.id);
    const root = await post("Deleted topic");
    const middle = await post("Deleted parent", root.id);
    const first = await post("Survivor", middle.id);
    const sibling = await post("Sibling", root.id);
    await remove(middle.id);
    const survivor = { ...first, replyTo: null };
    expect(await (await get(first.id)).json()).toEqual({
      root: { ...root, replyCount: 2 },
      messages: [survivor, sibling],
      hasMore: false,
    });
    expect((await get(root.id, `?after=${middle.id}`)).status).toBe(400);
    const reader = (
      await request(runtime, "/api/events", { cookie })
    ).body!.getReader();
    const next = async () =>
      JSON.parse(
        new TextDecoder()
          .decode((await reader.read()).value)
          .slice("data: ".length),
      );
    try {
      await next(); // ready
      const last = await post("Nested again", first.id);
      expect(last.threadRootId).toBe(root.id);
      expect(await next()).toEqual({ type: "message.created", message: last });
      expect(await next()).toMatchObject({
        type: "message.updated",
        message: { id: root.id, replyCount: 3 },
      });
      await remove(root.id);
      const promoted = { ...survivor, threadRootId: undefined, replyCount: 2 };
      expect(await next()).toMatchObject({
        type: "message.deleted",
        messageId: root.id,
        newRootId: first.id,
      });
      expect(await next()).toMatchObject({
        type: "message.updated",
        message: { id: first.id, replyCount: 2, replyTo: null },
      });
      expect((await get(root.id)).status).toBe(404);
      expect(await (await get(last.id)).json()).toEqual({
        root: promoted,
        messages: [
          { ...sibling, threadRootId: first.id, replyTo: null },
          { ...last, threadRootId: first.id },
        ],
        hasMore: false,
      });
      expect((await post("Still connected", sibling.id)).threadRootId).toBe(
        first.id,
      );
      expect(runtime.store.db.query("PRAGMA foreign_key_check").all()).toEqual(
        [],
      );
    } finally {
      await reader.cancel();
    }
  } finally {
    cleanup();
  }
});

test("v2 backfill walks existing reply chains and starts a new thread at a surviving orphan", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE messages (seq INTEGER PRIMARY KEY, id TEXT UNIQUE, conversation_id TEXT);
      CREATE TABLE message_replies (message_id TEXT PRIMARY KEY, parent_id TEXT);
      CREATE INDEX replies_parent ON message_replies(parent_id);
      INSERT INTO messages VALUES (1,'root','r'), (2,'child','r'), (3,'nested','r'),
        (4,'orphan','r'), (5,'other','r'), (6,'foreign','s');
      INSERT INTO message_replies VALUES ('child','root'), ('nested','child'),
        ('orphan',NULL), ('other','orphan'), ('foreign','root');
    `);
    db.exec(threadSchema);
    expect(
      db
        .query(
          "SELECT message_id, root_id, message_seq FROM message_replies WHERE root_id IS NOT NULL ORDER BY message_seq",
        )
        .values(),
    ).toEqual([
      ["child", "root", 2],
      ["nested", "root", 3],
      ["other", "orphan", 5],
    ]);
  } finally {
    db.close();
  }
});

test("thread-only replies stay out of history and unread counts and alert only the thread's followers", async () => {
  const { runtime, admin, cleanup } = await fixture();
  try {
    const cookie = await login(runtime);
    const alice = await user(runtime, cookie, "alice");
    const bob = await user(runtime, cookie, "bob");
    const carol = await user(runtime, cookie, "carol");
    const room = await channel(runtime, cookie, {
      memberIds: [alice.id, bob.id, carol.id],
    });
    const owner = client(runtime, cookie, room.id);
    const asAlice = client(runtime, await login(runtime, alice.email), room.id);
    const asBob = client(runtime, await login(runtime, bob.email), room.id);
    const carolCookie = await login(runtime, carol.email);
    const reader = (
      await request(runtime, "/api/events", { cookie: carolCookie })
    ).body!.getReader();
    const next = async () =>
      JSON.parse(
        new TextDecoder()
          .decode((await reader.read()).value)
          .slice("data: ".length),
      );
    let root: Message, hidden: Message, pinged: Message;
    let shared: Message, later: Message, last: Message;
    try {
      expect(await next()).toEqual({ type: "ready" });
      root = await owner.post("Release plan");
      expect(await next()).toEqual({ type: "message.created", message: root });
      hidden = await asAlice.post("Only for the thread", root.id, true);
      expect(hidden).toMatchObject({
        threadRootId: root.id,
        threadOnly: true,
        replyTo: { id: root.id },
      });
      // Only the root's author follows the thread so far.
      expect(await next()).toEqual({
        type: "message.created",
        message: hidden,
        alertIds: [admin.id],
      });
      expect(await next()).toMatchObject({
        type: "message.updated",
        message: { id: root.id, replyCount: 1 },
      });
      const mention = `@[carol](mention:${carol.id})`;
      pinged = await asBob.post(`Looping in ${mention}`, hidden.id, true);
      expect(pinged).toMatchObject({
        threadRootId: root.id,
        threadOnly: true,
        mentionIds: [carol.id],
      });
      expect(await next()).toEqual({
        type: "message.created",
        message: pinged,
        alertIds: [admin.id, alice.id, carol.id].sort(),
      });
      expect(await next()).toMatchObject({ type: "message.updated" });
      // Also sent to the conversation: an ordinary event that alerts everyone.
      shared = await asAlice.post("Also for everyone", root.id, false);
      expect(shared.threadOnly).toBeUndefined();
      expect(await next()).toEqual({
        type: "message.created",
        message: shared,
      });
      expect(await next()).toMatchObject({ type: "message.updated" });
      later = await owner.post("Next topic");
      expect(await next()).toEqual({ type: "message.created", message: later });
      last = await asBob.post("A late thread note", root.id, true);
      expect(await next()).toMatchObject({
        type: "message.created",
        alertIds: [admin.id, alice.id].sort(),
      });
    } finally {
      await reader.cancel();
    }

    const counted = { ...root, replyCount: 4 };
    const page = async (query = "") =>
      (await request(runtime, owner.path + query, { cookie })).json();
    const everything = [counted, shared, later];
    expect(await page()).toEqual({
      messages: everything,
      hasMore: false,
      hasNewer: false,
    });
    expect(await page("?limit=1")).toEqual({
      messages: [later],
      hasMore: true,
      hasNewer: false,
    });
    // A jump to a thread-only reply opens the history at its root.
    expect(await page(`?around=${pinged.id}`)).toEqual({
      messages: everything,
      hasMore: false,
      hasNewer: false,
    });
    expect(await page(`?around=${pinged.id}&limit=2`)).toEqual({
      messages: [counted, shared],
      hasMore: false,
      hasNewer: true,
    });
    expect(await page(`?before=${pinged.id}`)).toEqual({
      messages: [counted],
      hasMore: false,
      hasNewer: true,
    });
    expect(await page(`?after=${hidden.id}`)).toEqual({
      messages: [shared, later],
      hasMore: true,
      hasNewer: false,
    });
    expect(await page(`?after=${later.id}`)).toEqual({
      messages: [],
      hasMore: false,
      hasNewer: false,
    });
    expect(await (await owner.get(pinged.id)).json()).toEqual({
      root: counted,
      messages: [hidden, pinged, shared, last],
      hasMore: false,
    });
    const search = await request(runtime, "/api/search?q=looping", {
      cookie: carolCookie,
    });
    expect((await search.json()).messages).toEqual([pinged]);

    // Unread and mention counts follow the history, not the thread.
    const inbox = async () =>
      (
        await (
          await request(runtime, "/api/conversations", { cookie: carolCookie })
        ).json()
      ).conversations.find((c: Conversation) => c.id === room.id);
    expect(await inbox()).toMatchObject({
      unreadCount: 3,
      mentionCount: 0,
      firstUnreadId: root.id,
    });
    const read = await request(runtime, `/api/conversations/${room.id}/read`, {
      cookie: carolCookie,
      method: "PUT",
      body: { messageId: later.id },
    });
    expect(read.status).toBe(200);
    const caughtUp = await inbox();
    expect(caughtUp).toMatchObject({ unreadCount: 0, mentionCount: 0 });
    expect(caughtUp.firstUnreadId).toBeUndefined();

    for (const body of [
      { markdown: "Not a reply", threadOnly: true },
      { markdown: "Unclear", replyToId: root.id, threadOnly: "yes" },
    ])
      expect(
        (await request(runtime, owner.path, { cookie, method: "POST", body }))
          .status,
      ).toBe(400);
  } finally {
    cleanup();
  }
});

test("deleting a root returns its earliest thread-only reply to the history as the new root", async () => {
  const { runtime, cleanup } = await fixture();
  try {
    const cookie = await login(runtime);
    const room = await channel(runtime, cookie);
    const { path, post, get, remove } = client(runtime, cookie, room.id);
    const root = await post("Original topic");
    const first = await post("First thread note", root.id, true);
    const second = await post("Second thread note", first.id, true);
    const history = async () =>
      (await (await request(runtime, path, { cookie })).json()).messages;
    expect(await history()).toEqual([{ ...root, replyCount: 2 }]);
    await remove(root.id);
    const promoted = {
      ...first,
      threadRootId: undefined,
      threadOnly: undefined,
      replyTo: null,
      replyCount: 1,
    };
    expect(await history()).toEqual([promoted]);
    expect(await (await get(second.id)).json()).toEqual({
      root: promoted,
      messages: [{ ...second, threadRootId: first.id }],
      hasMore: false,
    });
  } finally {
    cleanup();
  }
});

test("upgrading to schema 4 keeps every earlier reply in the conversation history", async () => {
  const { runtime, config, cleanup } = await fixture();
  try {
    const cookie = await login(runtime);
    const room = await channel(runtime, cookie);
    const { path, post } = client(runtime, cookie, room.id);
    const root = await post("Before thread-only replies");
    const reply = await post("An earlier reply", root.id);
    // Recreate the version 3 shape: replies had no thread-only flag,
    // huddles were only recorded by the room they started in, and push
    // devices couldn't ring or register through the relay.
    runtime.store.db.exec(`
      ALTER TABLE message_replies DROP COLUMN thread_only;
      DROP TABLE huddle_attendance;
      DROP TABLE huddles;
      CREATE TABLE huddle_starts (
        room_sid TEXT PRIMARY KEY,
        message_id TEXT UNIQUE REFERENCES messages(id) ON DELETE SET NULL
      );
      DROP INDEX push_devices_voip;
      ALTER TABLE push_devices DROP COLUMN voip_hash;
      ALTER TABLE push_devices DROP COLUMN rings;
      ALTER TABLE push_devices DROP COLUMN via;
      PRAGMA user_version=3;
    `);
    const upgraded = await createStore(config);
    try {
      expect(upgraded.db.query("PRAGMA user_version").get()).toEqual({
        user_version: 7,
      });
      expect(upgraded.message(upgraded.getMessage(reply.id)!)).toEqual(reply);
    } finally {
      upgraded.close();
    }
    const history = await (await request(runtime, path, { cookie })).json();
    expect(history.messages).toEqual([{ ...root, replyCount: 1 }, reply]);
  } finally {
    cleanup();
  }
});
