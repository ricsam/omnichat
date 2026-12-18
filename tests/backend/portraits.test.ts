import { Database } from "bun:sqlite";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { expect, test } from "bun:test";
import { createStore } from "../../backend/store";
import { channel, fixture, login, request, user } from "./helpers";

test("portraits are opt-in, self-only and reflected in the directory and messages", async () => {
  const f = await fixture();
  try {
    const admin = await login(f.runtime);
    const alice = await user(f.runtime, admin, "alice");
    const cookie = await login(f.runtime, alice.email);
    const me = async () =>
      (await (await request(f.runtime, "/api/me", { cookie })).json()).user;
    const patch = (body: unknown) =>
      request(f.runtime, "/api/me/portrait", { method: "PATCH", cookie, body });
    expect(f.admin.portrait).toBeNull();
    expect((await me()).portrait).toBeNull();
    expect(
      (
        await request(f.runtime, "/api/me/portrait", {
          method: "PATCH",
          body: { portrait: 4 },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await request(f.runtime, "/api/me/portrait", {
          method: "PATCH",
          body: { portrait: 4 },
          cookie,
          origin: null,
        })
      ).status,
    ).toBe(403);
    for (const body of [
      {},
      { portrait: 0 },
      { portrait: 7 },
      { portrait: 1.5 },
      { portrait: "2" },
      { portrait: "https://example.test/portrait.png" },
      { portrait: 2, id: f.admin.id },
    ])
      expect((await patch(body)).status).toBe(400);
    expect((await me()).portrait).toBeNull();

    const room = await channel(f.runtime, cookie, { private: true });
    const messages = `/api/conversations/${room.id}/messages`;
    await request(f.runtime, messages, {
      cookie,
      method: "POST",
      body: { markdown: "Hello" },
    });
    const events = await request(f.runtime, "/api/events", { cookie: admin });
    const reader = events.body!.getReader();
    await reader.read(); // ready
    const changed = await patch({ portrait: 6 });
    expect(changed.status).toBe(200);
    const result = (await changed.json()).user;
    expect(result).toEqual(await me());
    expect(result.portrait).toBe(6);
    expect(result).not.toHaveProperty("password_hash");
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(
      'data: {"type":"conversations.changed"}\n\n',
    );
    await reader.cancel();
    for (const path of ["/api/users", "/api/admin/users"]) {
      const directory = await (
        await request(f.runtime, path, { cookie: admin })
      ).json();
      // Directory entries also list the person's workspace roles.
      expect(directory.users).toContainEqual({
        ...result,
        workspaces: { [f.workspace.id]: "member" },
      });
    }
    const history = await (
      await request(f.runtime, messages, { cookie })
    ).json();
    expect(history.messages[0].author).toEqual(result);
    expect((await (await patch({ portrait: 1 })).json()).user.portrait).toBe(1);
    expect((await patch({ portrait: null })).status).toBe(200);
    expect((await me()).portrait).toBeNull();
    expect(f.runtime.store.getUser(f.admin.id)!.portrait).toBeNull();
  } finally {
    f.cleanup();
  }
});

test("upgrading a pre-portrait store preserves accounts and leaves old uploads download-only", async () => {
  const f = await fixture();
  try {
    const cookie = await login(f.runtime);
    const room = await channel(f.runtime, cookie);
    // Build a real unversioned database independently of future migrations.
    const config = { ...f.config, dataDir: join(f.dir, "old-store") };
    mkdirSync(config.dataDir);
    const db = new Database(join(config.dataDir, "omnichat.sqlite"));
    db.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL,role TEXT NOT NULL,disabled INTEGER NOT NULL DEFAULT 0,password_hash TEXT,created_at TEXT NOT NULL);
      CREATE TABLE attachments (id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL,uploader_id TEXT NOT NULL,message_id TEXT,name TEXT NOT NULL,size INTEGER NOT NULL,type TEXT NOT NULL,created_at TEXT NOT NULL);
    `);
    db.query("INSERT INTO users VALUES(?,?,?,?,?,?,?)").run(
      f.admin.id,
      f.admin.email,
      f.admin.name,
      f.admin.role,
      0,
      f.admin.password_hash,
      f.admin.created_at,
    );
    const id = crypto.randomUUID();
    db.query(
      "INSERT INTO attachments(id,conversation_id,uploader_id,name,size,type,created_at) VALUES(?,?,?,?,?,?,?)",
    ).run(
      id,
      room.id,
      f.admin.id,
      "photo.png",
      50,
      "image/png",
      new Date().toISOString(),
    );
    db.close();
    const upgraded = await createStore(config);
    try {
      expect(upgraded.getUser(f.admin.id)).toEqual(f.admin);
      expect(upgraded.getAttachment(id)).toMatchObject({
        name: "photo.png",
        preview_width: null,
        preview_height: null,
      });
      upgraded.db
        .query("UPDATE users SET portrait=3 WHERE id=?")
        .run(f.admin.id);
    } finally {
      upgraded.close();
    }
    const reopened = await createStore(config);
    try {
      expect(reopened.getUser(f.admin.id)?.portrait).toBe(3);
    } finally {
      reopened.close();
    }
  } finally {
    f.cleanup();
  }
});
