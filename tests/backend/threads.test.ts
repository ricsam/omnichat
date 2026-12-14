import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { threadSchema } from "../../backend/threads";
import type { Message } from "../../shared/types";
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
    async post(markdown: string, replyToId?: string): Promise<Message> {
      const response = await request(runtime, path, {
        cookie,
        method: "POST",
        body: { markdown, replyToId },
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
