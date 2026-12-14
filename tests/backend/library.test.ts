import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { librarySchema } from "../../backend/library";
import type { Message, RealtimeEvent } from "../../shared/types";
import {
  channel,
  fixture,
  login,
  request,
  type Runtime,
  user,
} from "./helpers";

function client(runtime: Runtime, cookie: string) {
  return {
    async get(path: string) {
      const response = await request(runtime, `/api${path}`, { cookie });
      expect(response.status).toBe(200);
      return response.json();
    },
    async send(id: string, markdown: string): Promise<Message> {
      const response = await request(
        runtime,
        `/api/conversations/${id}/messages`,
        {
          cookie,
          method: "POST",
          body: { markdown },
        },
      );
      expect(response.status).toBe(201);
      return (await response.json()).message;
    },
    async mark(message: Message, kind: "save" | "pin", method = "PUT") {
      const response = await request(
        runtime,
        `/api/messages/${message.id}/${kind}`,
        { cookie, method },
      );
      expect(await response.json()).toEqual({ ok: true });
    },
  };
}

test("library migration indexes old messages and cascades user and message deletion", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE users(id TEXT PRIMARY KEY);
      CREATE TABLE messages(seq INTEGER PRIMARY KEY, markdown TEXT NOT NULL);
      INSERT INTO users VALUES ('a'), ('b');
      INSERT INTO messages VALUES (1,'Earlier history');`);
    db.transaction(() => db.exec(librarySchema))();
    expect(
      db
        .query(
          "SELECT rowid FROM message_search WHERE message_search MATCH 'earl*'",
        )
        .get(),
    ).toEqual({ rowid: 1 });
    db.exec(`INSERT INTO message_pins VALUES (1);
      INSERT INTO message_saves VALUES ('a',1), ('b',1);
      DELETE FROM users WHERE id='a';`);
    expect(db.query("SELECT user_id FROM message_saves").all()).toEqual([
      { user_id: "b" },
    ]);
    db.exec("DELETE FROM messages");
    expect(db.query("SELECT * FROM message_pins").all()).toEqual([]);
    expect(db.query("SELECT * FROM message_saves").all()).toEqual([]);
    // Verify the index itself, not just the join with the content table.
    db.exec(
      "INSERT INTO message_search(message_search,rank) VALUES('integrity-check',1)",
    );
  } finally {
    db.close();
  }
});

test("search uses literal ANDed prefixes, newest first, and reflects edits and deletes", async () => {
  const { runtime, cleanup } = await fixture();
  try {
    const cookie = await login(runtime);
    const { get, send } = client(runtime, cookie);
    const a = await channel(runtime, cookie);
    const b = await channel(runtime, cookie);
    const old = await send(a.id, "Café opening rehearsal");
    const recent = await send(b.id, "Rehearsing at the cafeteria");
    await send(a.id, "Rehearsal alone");
    const query = "/search?q=CAF+reh&limit=1";
    expect(await get(query)).toEqual({ messages: [recent], hasMore: true });
    expect(await get(`${query}&before=${recent.id}`)).toEqual({
      messages: [old],
      hasMore: false,
    });
    expect(await get(`${query}&conversationId=${a.id}`)).toEqual({
      messages: [old],
      hasMore: false,
    });
    expect(await get("/search?q=caFE%22%2A%28-reh%29")).toEqual({
      messages: [recent, old],
      hasMore: false,
    });
    expect((await get("/search?q=caf+OR+alone")).messages).toEqual([]);
    for (const suffix of [
      "",
      "?q=***",
      `?q=${"a".repeat(201)}`,
      `?q=${"a+".repeat(17)}`,
      "?q=a&limit=0",
      "?q=a&limit=101",
      "?q=a&limit=1.5",
      "?q=a&before=missing",
      `?q=a&conversationId=${a.id}&before=${recent.id}`,
    ]) {
      expect(
        (await request(runtime, `/api/search${suffix}`, { cookie })).status,
      ).toBe(400);
    }
    const url = `/api/messages/${recent.id}`;
    expect(
      (
        await request(runtime, url, {
          cookie,
          method: "PATCH",
          body: { markdown: "Updated note" },
        })
      ).status,
    ).toBe(200);
    expect(await get(query)).toEqual({ messages: [old], hasMore: false });
    expect((await get("/search?q=upd")).messages[0].id).toBe(recent.id);
    expect(
      (await request(runtime, url, { cookie, method: "DELETE" })).status,
    ).toBe(200);
    expect((await get("/search?q=upd")).messages).toEqual([]);
  } finally {
    cleanup();
  }
});

test("even an admin cannot read, mark or use cursors from unjoined public or private rooms", async () => {
  const { runtime, cleanup } = await fixture();
  try {
    const cookie = await login(runtime);
    const admin = client(runtime, cookie);
    const joined = await channel(runtime, cookie);
    const visible = await admin.send(joined.id, "Meeting");
    const other = await login(
      runtime,
      (await user(runtime, cookie, "alice")).email,
    );
    const alice = client(runtime, other);
    for (const isPrivate of [false, true]) {
      const room = await channel(runtime, other, { private: isPrivate });
      const hidden = await alice.send(room.id, "Meeting in another room");
      for (const kind of ["pin", "save"] as const) {
        await alice.mark(hidden, kind);
        for (const method of ["PUT", "DELETE"]) {
          expect(
            (
              await request(runtime, `/api/messages/${hidden.id}/${kind}`, {
                cookie,
                method,
              })
            ).status,
          ).toBe(404);
        }
      }
      for (const path of [
        `/api/conversations/${room.id}/pins`,
        `/api/search?q=meet&conversationId=${room.id}`,
      ]) {
        expect((await request(runtime, path, { cookie })).status).toBe(404);
      }
      for (const path of [
        "/api/search?q=meet&",
        "/api/saved?",
        `/api/conversations/${joined.id}/pins?`,
      ]) {
        expect(
          (await request(runtime, `${path}before=${hidden.id}`, { cookie }))
            .status,
        ).toBe(400);
      }
    }
    expect(await admin.get("/search?q=meet&limit=1")).toEqual({
      messages: [visible],
      hasMore: false,
    });
    expect(await admin.get("/saved/ids")).toEqual({ ids: [] });
    expect((await request(runtime, "/api/search?q=meet")).status).toBe(401);
    expect(
      (
        await request(runtime, `/api/messages/${visible.id}/pin`, {
          cookie,
          method: "PUT",
          origin: null,
        })
      ).status,
    ).toBe(403);
  } finally {
    cleanup();
  }
});

test("pins and saves paginate by message, and saves stop appearing when membership ends", async () => {
  const { runtime, admin, cleanup } = await fixture();
  try {
    const cookie = await login(runtime);
    const { send, mark, get } = client(runtime, cookie);
    const a = await channel(runtime, cookie);
    const b = await channel(runtime, cookie);
    const first = await send(a.id, "First");
    const second = await send(a.id, "Second");
    const other = await send(b.id, "Other");
    for (const message of [other, second, first]) {
      await mark(message, "pin");
      await mark(message, "save");
    }
    const pinned = { ...other, pinned: true };
    expect(await get("/saved?limit=1")).toEqual({
      messages: [pinned],
      hasMore: true,
    });
    expect(await get("/saved/ids")).toEqual({
      ids: [other.id, second.id, first.id],
    });
    const pins = `/conversations/${a.id}/pins?limit=1`;
    expect(await get(pins)).toEqual({
      messages: [{ ...second, pinned: true }],
      hasMore: true,
    });
    for (const path of [pins, "/saved?limit=1"]) {
      expect(await get(`${path}&before=${second.id}`)).toEqual({
        messages: [{ ...first, pinned: true }],
        hasMore: false,
      });
    }
    runtime.store.db
      .query("DELETE FROM members WHERE user_id=? AND conversation_id=?")
      .run(admin.id, a.id);
    expect(await get("/saved/ids")).toEqual({ ids: [other.id] });
    expect(await get("/saved")).toEqual({ messages: [pinned], hasMore: false });
  } finally {
    cleanup();
  }
});

async function libraryEvents(response: Response) {
  return (await response.text())
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line): RealtimeEvent => JSON.parse(line.slice(6)))
    .filter(
      (event) =>
        event.type === "message.updated" || event.type === "saved.changed",
    );
}

test("saves and events are private; pin updates are idempotent and shared only with members", async () => {
  const { runtime, cleanup } = await fixture();
  try {
    const cookie = await login(runtime);
    const member = await user(runtime, cookie, "alice");
    const a = await login(runtime, member.email);
    const b = await login(runtime, (await user(runtime, cookie, "bob")).email);
    const admin = client(runtime, cookie);
    const alice = client(runtime, a);
    const room = await channel(runtime, cookie, { memberIds: [member.id] });
    const message = await admin.send(room.id, "Shared");
    const streams = await Promise.all(
      [cookie, a, b].map((cookie) =>
        request(runtime, "/api/events", { cookie }),
      ),
    );
    for (let i = 0; i < 2; i++) {
      await admin.mark(message, "save");
      await alice.mark(message, "pin");
    }
    await alice.mark(message, "save", "DELETE");
    const pinned = { ...message, pinned: true };
    expect(await admin.get("/saved")).toEqual({
      messages: [pinned],
      hasMore: false,
    });
    expect(await alice.get("/saved")).toEqual({ messages: [], hasMore: false });
    expect(await alice.get("/saved/ids")).toEqual({ ids: [] });
    expect(
      (await alice.get(`/conversations/${room.id}/messages`)).messages,
    ).toEqual([pinned]);
    for (let i = 0; i < 2; i++) {
      await admin.mark(message, "pin", "DELETE");
      await admin.mark(message, "save", "DELETE");
    }
    runtime.hub.close();
    const [mine, theirs, outside] = await Promise.all(
      streams.map(libraryEvents),
    );
    const changed: RealtimeEvent = { type: "saved.changed" };
    const pin: RealtimeEvent = { type: "message.updated", message: pinned };
    const unpin: RealtimeEvent = { type: "message.updated", message };
    expect(mine).toEqual([changed, pin, unpin, changed]);
    expect(theirs).toEqual([pin, unpin]);
    expect(outside).toEqual([]);
  } finally {
    cleanup();
  }
});
