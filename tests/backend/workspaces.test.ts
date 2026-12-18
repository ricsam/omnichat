import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { Conversation, User, Workspace } from "../../shared/types";
import { createApp } from "../../backend/app";
import { createStore } from "../../backend/store";
import { PASSWORD, channel, fixture, login, request, user } from "./helpers";

type Runtime = Awaited<ReturnType<typeof fixture>>["runtime"];

function api(runtime: Runtime) {
  const call = async (
    cookie: string,
    path: string,
    method = "GET",
    body?: unknown,
  ) => {
    const response = await request(runtime, path, { method, cookie, body });
    return { status: response.status, body: await response.json() };
  };
  return {
    call,
    workspaces: async (cookie: string) =>
      (await call(cookie, "/api/workspaces")).body as {
        workspaces: Workspace[];
        joinable: Workspace[];
      },
    conversations: async (cookie: string, workspaceId?: string) =>
      (
        await call(
          cookie,
          `/api/conversations${workspaceId ? `?workspaceId=${workspaceId}` : ""}`,
        )
      ).body.conversations as Conversation[],
    users: async (cookie: string) =>
      (await call(cookie, "/api/users")).body.users as User[],
    create: async (cookie: string, name: string) =>
      (await call(cookie, "/api/workspaces", "POST", { name })).body
        .workspace as Workspace,
    add: (
      cookie: string,
      workspaceId: string,
      body: {
        email: string;
        role: string;
        name?: string;
        password?: string;
        channelIds?: string[];
      },
    ) => call(cookie, `/api/workspaces/${workspaceId}/members`, "POST", body),
    role: (cookie: string, workspaceId: string, userId: string, role: string) =>
      call(
        cookie,
        `/api/workspaces/${workspaceId}/members/${userId}`,
        "PATCH",
        { role },
      ),
    remove: (cookie: string, workspaceId: string, userId: string) =>
      call(
        cookie,
        `/api/workspaces/${workspaceId}/members/${userId}`,
        "DELETE",
      ),
  };
}

const newAccount = (name: string, role = "member") => ({
  email: `${name}@example.com`,
  name,
  password: PASSWORD,
  role,
});

test("upgrading puts every account and conversation in one workspace named after the server", async () => {
  const f = await fixture({ name: "Acme" });
  let upgraded: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    const admin = await login(f.runtime);
    const alice = await user(f.runtime, admin, "alice");
    const bob = await user(f.runtime, admin, "bob");
    const second = await user(f.runtime, admin, "second", "admin");
    const a = await login(f.runtime, alice.email);
    const room = await channel(f.runtime, a, { name: "design" });
    const secret = await channel(f.runtime, a, {
      private: true,
      memberIds: [bob.id],
    });
    const dm = (
      await (
        await request(f.runtime, "/api/dms", {
          method: "POST",
          cookie: a,
          body: { userIds: [bob.id] },
        })
      ).json()
    ).conversation as Conversation;
    const posted = await request(
      f.runtime,
      `/api/conversations/${room.id}/messages`,
      { method: "POST", cookie: a, body: { markdown: "Before workspaces" } },
    );
    expect(posted.status).toBe(201);

    // Rewind the database to version 7: conversations lose their workspace
    // columns (rebuilt, since columns with foreign keys can't be dropped),
    // DM keys lose their workspace prefix and the workspace tables go.
    const path = join(f.config.dataDir, "omnichat.sqlite");
    const raw = new Database(path);
    raw.exec(`
      PRAGMA foreign_keys=OFF;
      BEGIN;
      CREATE TABLE conversations_v7 (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('channel','dm')), name TEXT NOT NULL,
        description TEXT NOT NULL, private INTEGER NOT NULL, dm_key TEXT UNIQUE, created_at TEXT NOT NULL
      );
      INSERT INTO conversations_v7
        SELECT id, kind, name, description, private, substr(dm_key, 38), created_at FROM conversations;
      DROP TABLE conversations;
      ALTER TABLE conversations_v7 RENAME TO conversations;
      ALTER TABLE members DROP COLUMN role;
      DROP TABLE workspace_members;
      DROP TABLE workspaces;
      PRAGMA user_version=7;
      COMMIT;
    `);
    expect(
      raw
        .query<{ dm_key: string }, [string]>(
          "SELECT dm_key FROM conversations WHERE id=?",
        )
        .get(dm.id)!.dm_key,
    ).toBe([alice.id, bob.id].sort().join(","));
    raw.close();

    const store = await createStore({ ...f.config, name: "Acme" });
    upgraded = await createApp(f.config, store);
    expect(store.db.query("PRAGMA user_version").get()).toEqual({
      user_version: 8,
    });
    const [workspace, ...others] = store.db
      .query<
        {
          id: string;
          name: string;
          primary_owner_id: string;
          default_for_new_accounts: number;
          join_mode: string;
        },
        []
      >("SELECT * FROM workspaces")
      .all();
    expect(others).toEqual([]);
    expect(workspace).toMatchObject({
      name: "Acme",
      primary_owner_id: f.admin.id,
      default_for_new_accounts: 1,
      join_mode: "invite",
    });
    expect(
      Object.fromEntries(
        store.db
          .query<{ user_id: string; role: string }, []>(
            "SELECT user_id, role FROM workspace_members",
          )
          .all()
          .map((m) => [m.user_id, m.role]),
      ),
    ).toEqual({
      [f.admin.id]: "owner",
      [second.id]: "owner",
      [alice.id]: "member",
      [bob.id]: "member",
    });
    expect(
      store.db
        .query<{ n: number }, [string]>(
          "SELECT COUNT(*) AS n FROM conversations WHERE workspace_id IS NOT ?",
        )
        .get(workspace!.id)!.n,
    ).toBe(0);

    // The upgraded server serves the same conversations in that workspace.
    const call = (
      cookie: string,
      path: string,
      method = "GET",
      body?: unknown,
    ) =>
      upgraded!.app.fetch(
        new Request(`${f.config.appUrl}${path}`, {
          method,
          headers: {
            Cookie: cookie,
            Origin: f.config.appUrl,
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        }),
        { remoteAddress: "127.0.0.1" },
      );
    const listing = (await (await call(a, "/api/conversations")).json())
      .conversations as Conversation[];
    expect(listing.map((c) => c.id).sort()).toEqual(
      [room.id, secret.id, dm.id].sort(),
    );
    expect(
      listing.every((c) => c.workspaceId === workspace!.id && !c.archived),
    ).toBe(true);
    const history = await (
      await call(a, `/api/conversations/${room.id}/messages`)
    ).json();
    expect(
      history.messages.map((m: { markdown: string }) => m.markdown),
    ).toEqual(["Before workspaces"]);
    // Exact DM membership is still found after the key gained its workspace.
    const reused = await (
      await call(a, "/api/dms", "POST", { userIds: [bob.id] })
    ).json();
    expect(reused.conversation.id).toBe(dm.id);
  } finally {
    upgraded?.close();
    upgraded?.store.close();
    f.cleanup();
  }
});

test("each workspace keeps its conversations, people, presence and search to itself", async () => {
  const f = await fixture();
  try {
    const call = api(f.runtime);
    const admin = await login(f.runtime);
    const alice = await user(f.runtime, admin, "alice");
    const a = await login(f.runtime, alice.email);
    expect(
      (await call.call(a, "/api/workspaces", "POST", { name: "Beta" })).status,
    ).toBe(403);
    const beta = await call.create(admin, "Beta");
    expect(beta).toMatchObject({
      name: "Beta",
      role: "owner",
      primaryOwnerId: f.admin.id,
      joinMode: "invite",
      defaultForNewAccounts: false,
      memberCount: 1,
    });
    const [general] = await call.conversations(admin, beta.id);
    expect(general).toMatchObject({
      name: "general",
      defaultChannel: true,
      private: false,
      managerIds: [f.admin.id],
      createdBy: f.admin.id,
    });
    // Invite-only workspaces stay out of sight for other people.
    expect(await call.workspaces(a)).toMatchObject({
      workspaces: [{ id: f.workspace.id, role: "member" }],
      joinable: [],
    });
    expect((await call.workspaces(admin)).workspaces.map((w) => w.id)).toEqual([
      f.workspace.id,
      beta.id,
    ]);

    // A new account added to Beta joins only Beta, and its default channel.
    const added = await call.add(admin, beta.id, newAccount("bob"));
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({
      created: true,
      member: { email: "bob@example.com", workspaceRole: "member" },
    });
    const bob = added.body.member as User;
    const b = await login(f.runtime, bob.email);
    expect((await call.workspaces(b)).workspaces.map((w) => w.id)).toEqual([
      beta.id,
    ]);
    expect((await call.conversations(b)).map((c) => c.id)).toEqual([
      general!.id,
    ]);
    const room = await channel(f.runtime, a, { name: "alpha-only" });
    expect((await call.conversations(a)).map((c) => c.id)).toEqual([room.id]);
    expect((await call.conversations(admin)).map((c) => c.id).sort()).toEqual(
      [room.id, general!.id].sort(),
    );
    expect((await call.users(a)).map((u) => u.id).sort()).toEqual(
      [f.admin.id, alice.id].sort(),
    );
    expect(
      Object.fromEntries(
        (await call.users(b)).map((u) => [u.id, u.workspaces]),
      ),
    ).toEqual({
      [f.admin.id]: { [beta.id]: "owner" },
      [bob.id]: { [beta.id]: "member" },
    });
    expect(
      (await call.users(admin)).find((u) => u.id === f.admin.id)!.workspaces,
    ).toEqual({ [f.workspace.id]: "owner", [beta.id]: "owner" });
    expect(
      (await call.call(a, `/api/users?workspaceId=${beta.id}`)).status,
    ).toBe(404);
    expect(
      (await call.call(a, `/api/conversations?workspaceId=${beta.id}`)).status,
    ).toBe(404);

    // No way into another workspace's conversations or people.
    for (const [method, path, body] of [
      ["GET", `/api/conversations/${general!.id}`],
      ["POST", `/api/conversations/${general!.id}/join`],
      ["GET", `/api/conversations/${general!.id}/messages`],
      [
        "POST",
        `/api/conversations/${general!.id}/messages`,
        { markdown: "Hi" },
      ],
      ["PATCH", `/api/conversations/${general!.id}`, { topic: "Hi" }],
      ["GET", `/api/workspaces/${beta.id}/members`],
      ["POST", `/api/workspaces/${beta.id}/join`],
    ] as const)
      expect((await call.call(a, path, method, body)).status).toBe(404);
    expect(
      (await call.call(a, "/api/dms", "POST", { userIds: [bob.id] })).status,
    ).toBe(400);
    expect(
      (
        await call.call(a, "/api/conversations", "POST", {
          name: "sneaky",
          workspaceId: beta.id,
        })
      ).status,
    ).toBe(404);

    // Presence only reaches people who share a workspace.
    const stream = await request(f.runtime, "/api/events", { cookie: b });
    const reader = stream.body!.getReader();
    await reader.read();
    expect(
      (await call.call(a, "/api/presence")).body.userIds.includes(bob.id),
    ).toBe(false);
    expect(
      (await call.call(admin, "/api/presence")).body.userIds.includes(bob.id),
    ).toBe(true);
    await reader.cancel();

    // Without a workspace, a DM goes to the first one everyone shares.
    const dm = (
      await call.call(admin, "/api/dms", "POST", { userIds: [bob.id] })
    ).body.conversation as Conversation;
    expect(dm.workspaceId).toBe(beta.id);
    // The same people get a separate DM in each workspace they share.
    expect(
      (await call.add(admin, beta.id, { email: alice.email, role: "member" }))
        .body.created,
    ).toBe(false);
    const alphaDm = (
      await call.call(admin, "/api/dms", "POST", { userIds: [alice.id] })
    ).body.conversation as Conversation;
    const betaDm = (
      await call.call(admin, "/api/dms", "POST", {
        userIds: [alice.id],
        workspaceId: beta.id,
      })
    ).body.conversation as Conversation;
    expect(alphaDm.workspaceId).toBe(f.workspace.id);
    expect(betaDm.workspaceId).toBe(beta.id);
    expect(betaDm.id).not.toBe(alphaDm.id);
    expect(
      (
        await call.call(admin, "/api/dms", "POST", {
          userIds: [alice.id],
          workspaceId: beta.id,
        })
      ).body.conversation.id,
    ).toBe(betaDm.id);

    // Search and saved messages can be limited to one workspace.
    for (const [cookie, id] of [
      [a, room.id],
      [b, general!.id],
    ] as const)
      expect(
        (
          await call.call(cookie, `/api/conversations/${id}/messages`, "POST", {
            markdown: "Quarterly roadmap",
          })
        ).status,
      ).toBe(201);
    await call.call(a, `/api/conversations/${general!.id}/join`, "POST");
    const found = async (workspaceId?: string) =>
      (
        await call.call(
          a,
          `/api/search?q=roadmap${workspaceId ? `&workspaceId=${workspaceId}` : ""}`,
        )
      ).body.messages.map((m: { conversationId: string }) => m.conversationId);
    expect((await found()).sort()).toEqual([room.id, general!.id].sort());
    expect(await found(f.workspace.id)).toEqual([room.id]);
    expect(await found(beta.id)).toEqual([general!.id]);
    expect(
      (
        await call.call(
          b,
          `/api/search?q=roadmap&workspaceId=${f.workspace.id}`,
        )
      ).status,
    ).toBe(404);
  } finally {
    f.cleanup();
  }
});

test("workspace roles follow Slack's hierarchy for adding, promoting and removing people", async () => {
  const f = await fixture();
  try {
    const call = api(f.runtime);
    const admin = await login(f.runtime);
    const beta = await call.create(admin, "Beta");
    const add = async (name: string, role: string) => {
      const result = await call.add(admin, beta.id, newAccount(name, role));
      expect(result.status).toBe(201);
      return {
        id: (result.body.member as User).id,
        cookie: await login(f.runtime, `${name}@example.com`),
      };
    };
    const owner = await add("olivia", "owner");
    const boss = await add("adam", "admin");
    const member = await add("maria", "member");
    const guest = await add("gus", "guest");

    // Admins add members, guests and admins, never owners.
    expect(
      (await call.add(boss.cookie, beta.id, newAccount("otto", "owner")))
        .status,
    ).toBe(403);
    const extra = await call.add(boss.cookie, beta.id, newAccount("eve"));
    expect(extra.status).toBe(201);
    expect(
      (
        await call.add(boss.cookie, beta.id, {
          email: "eve@example.com",
          role: "member",
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call.add(boss.cookie, beta.id, {
          email: "nobody@example.com",
          role: "member",
        })
      ).status,
    ).toBe(400);
    expect(
      (await call.add(member.cookie, beta.id, newAccount("mallory"))).status,
    ).toBe(403);
    expect(
      (await call.call(member.cookie, `/api/workspaces/${beta.id}/members`))
        .status,
    ).toBe(403);
    const listed = (
      await call.call(boss.cookie, `/api/workspaces/${beta.id}/members`)
    ).body.members as { id: string; workspaceRole: string }[];
    expect(
      Object.fromEntries(listed.map((m) => [m.id, m.workspaceRole])),
    ).toMatchObject({
      [f.admin.id]: "owner",
      [owner.id]: "owner",
      [boss.id]: "admin",
      [member.id]: "member",
      [guest.id]: "guest",
    });

    // Admins promote members and guests to admin, switch them between
    // member and guest, but can't demote admins or touch owners.
    expect(
      (await call.role(boss.cookie, beta.id, member.id, "admin")).status,
    ).toBe(200);
    expect(
      (await call.role(boss.cookie, beta.id, member.id, "member")).status,
    ).toBe(403);
    expect(
      (await call.role(boss.cookie, beta.id, guest.id, "member")).status,
    ).toBe(200);
    expect(
      (await call.role(boss.cookie, beta.id, guest.id, "guest")).status,
    ).toBe(200);
    expect(
      (await call.role(boss.cookie, beta.id, owner.id, "member")).status,
    ).toBe(403);
    expect(
      (await call.role(boss.cookie, beta.id, guest.id, "owner")).status,
    ).toBe(403);
    // Owners promote people to owner and demote admins, but not other owners.
    expect(
      (await call.role(owner.cookie, beta.id, member.id, "member")).status,
    ).toBe(200);
    expect(
      (await call.role(owner.cookie, beta.id, member.id, "owner")).status,
    ).toBe(200);
    expect(
      (await call.role(owner.cookie, beta.id, member.id, "admin")).status,
    ).toBe(403);
    expect(
      (await call.role(owner.cookie, beta.id, f.admin.id, "member")).status,
    ).toBe(403);
    // The primary owner changes any role; nobody changes their own.
    expect((await call.role(admin, beta.id, member.id, "member")).status).toBe(
      200,
    );
    expect(
      (await call.role(owner.cookie, beta.id, owner.id, "admin")).status,
    ).toBe(403);
    expect(
      (await call.role(member.cookie, beta.id, guest.id, "member")).status,
    ).toBe(403);

    // Admins remove members and guests, owners also admins; nobody removes
    // the primary owner.
    expect((await call.remove(boss.cookie, beta.id, owner.id)).status).toBe(
      403,
    );
    expect(
      (await call.remove(boss.cookie, beta.id, extra.body.member.id)).status,
    ).toBe(200);
    expect((await call.remove(owner.cookie, beta.id, f.admin.id)).status).toBe(
      403,
    );
    expect((await call.remove(admin, beta.id, f.admin.id)).status).toBe(403);
    expect((await call.remove(owner.cookie, beta.id, boss.id)).status).toBe(
      200,
    );
    expect(
      (await call.workspaces(boss.cookie)).workspaces.map((w) => w.id),
    ).not.toContain(beta.id);

    // Workspace settings: admins edit the name, owners the permissions,
    // server administrators which workspaces new accounts join.
    const patch = (cookie: string, body: object) =>
      call.call(cookie, `/api/workspaces/${beta.id}`, "PATCH", body);
    expect((await patch(member.cookie, { name: "Gamma" })).status).toBe(403);
    expect(
      (await call.role(owner.cookie, beta.id, member.id, "admin")).status,
    ).toBe(200);
    expect((await patch(member.cookie, { name: "Beta team" })).status).toBe(
      200,
    );
    expect(
      (await patch(member.cookie, { channelCreation: "admins" })).status,
    ).toBe(403);
    expect(
      (await patch(owner.cookie, { channelCreation: "admins" })).status,
    ).toBe(200);
    expect(
      (await patch(owner.cookie, { defaultForNewAccounts: true })).status,
    ).toBe(403);
    const regular = await add("rita", "member");
    expect(
      (
        await call.call(regular.cookie, "/api/conversations", "POST", {
          name: "ideas",
          workspaceId: beta.id,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call.call(member.cookie, "/api/conversations", "POST", {
          name: "ideas",
          workspaceId: beta.id,
        })
      ).status,
    ).toBe(201);
    expect((await patch(admin, { defaultForNewAccounts: true })).status).toBe(
      200,
    );
    const fresh = await user(f.runtime, admin, "nina");
    expect(
      (await call.workspaces(await login(f.runtime, fresh.email))).workspaces
        .map((w) => w.id)
        .sort(),
    ).toEqual([f.workspace.id, beta.id].sort());

    // Primary ownership moves to an active member who isn't a guest.
    expect(
      (await patch(owner.cookie, { primaryOwnerId: owner.id })).status,
    ).toBe(403);
    expect((await patch(admin, { primaryOwnerId: guest.id })).status).toBe(400);
    const moved = await patch(admin, { primaryOwnerId: member.id });
    expect(moved.status).toBe(200);
    expect(moved.body.workspace.primaryOwnerId).toBe(member.id);
    expect(
      (
        await call.call(
          member.cookie,
          `/api/workspaces/${beta.id}/leave`,
          "POST",
        )
      ).status,
    ).toBe(409);
    expect(
      (await call.call(owner.cookie, `/api/workspaces/${beta.id}`, "DELETE"))
        .status,
    ).toBe(403);
    expect(
      (await call.call(member.cookie, `/api/workspaces/${beta.id}`, "DELETE"))
        .status,
    ).toBe(200);
    expect((await call.workspaces(admin)).workspaces.map((w) => w.id)).toEqual([
      f.workspace.id,
    ]);
    expect(
      (await call.call(admin, `/api/workspaces/${f.workspace.id}`, "DELETE"))
        .status,
    ).toBe(409);
  } finally {
    f.cleanup();
  }
});

test("leaving or being removed from a workspace ends access to its DMs until people return", async () => {
  const f = await fixture();
  try {
    const call = api(f.runtime);
    const admin = await login(f.runtime);
    const beta = await call.create(admin, "Beta");
    const alice = await user(f.runtime, admin, "alice");
    const a = await login(f.runtime, alice.email);
    expect((await call.workspaces(a)).joinable).toEqual([]);
    await call.call(admin, `/api/workspaces/${beta.id}`, "PATCH", {
      joinMode: "open",
    });
    expect((await call.workspaces(a)).joinable.map((w) => w.id)).toEqual([
      beta.id,
    ]);
    const joined = await call.call(
      a,
      `/api/workspaces/${beta.id}/join`,
      "POST",
    );
    expect(joined.body.workspace.role).toBe("member");
    const general = (await call.conversations(a, beta.id))[0]!;
    expect(general.joined).toBe(true);

    const bob = (await call.add(admin, beta.id, newAccount("bob"))).body
      .member as User;
    const b = await login(f.runtime, bob.email);
    const dm = (
      await call.call(a, "/api/dms", "POST", {
        userIds: [bob.id],
        workspaceId: beta.id,
      })
    ).body.conversation as Conversation;
    await call.call(a, `/api/conversations/${dm.id}/messages`, "POST", {
      markdown: "Hello Bob",
    });
    const secret = await channel(f.runtime, b, {
      private: true,
      workspaceId: beta.id,
      memberIds: [alice.id],
    });
    const events = await request(f.runtime, "/api/events", { cookie: b });
    const reader = events.body!.getReader();
    await reader.read();
    expect((await call.remove(admin, beta.id, bob.id)).status).toBe(200);
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(
      'data: {"type":"conversations.changed"}\n\n',
    );
    await reader.cancel();
    expect(
      (await call.call(b, `/api/conversations/${dm.id}/messages`)).status,
    ).toBe(404);
    expect(await call.conversations(b)).toEqual([]);
    // The others keep the DM, with Bob still in it.
    expect(
      (await call.conversations(a, beta.id)).find((c) => c.id === dm.id)!
        .memberIds,
    ).toContain(bob.id);
    // His channel memberships end; returning restores only the DM.
    expect(
      (await call.conversations(a, beta.id)).find((c) => c.id === secret.id)!
        .memberIds,
    ).toEqual([alice.id]);
    expect(
      (await call.add(admin, beta.id, { email: bob.email, role: "member" }))
        .status,
    ).toBe(201);
    const history = (await call.call(b, `/api/conversations/${dm.id}/messages`))
      .body.messages as { markdown: string }[];
    expect(history.map((m) => m.markdown)).toEqual(["Hello Bob"]);
    expect((await call.conversations(b)).some((c) => c.id === secret.id)).toBe(
      false,
    );

    // Leaving works the same way.
    expect(
      (await call.call(a, `/api/workspaces/${beta.id}/leave`, "POST")).status,
    ).toBe(200);
    expect(
      (await call.call(a, `/api/conversations/${dm.id}/messages`)).status,
    ).toBe(404);
    expect(
      (await call.call(a, `/api/workspaces/${beta.id}/leave`, "POST")).status,
    ).toBe(404);
  } finally {
    f.cleanup();
  }
});

test("guests only see the channels they're added to and the people in them", async () => {
  const f = await fixture();
  try {
    const call = api(f.runtime);
    const admin = await login(f.runtime);
    const alice = await user(f.runtime, admin, "alice");
    const bob = await user(f.runtime, admin, "bob");
    const a = await login(f.runtime, alice.email);
    const project = await channel(f.runtime, a, {
      name: "project",
      private: true,
      memberIds: [bob.id],
    });
    const lobby = await channel(f.runtime, a, { name: "lobby" });
    const outside = await channel(f.runtime, admin, {
      name: "outside",
      private: true,
    });
    expect(
      (
        await call.add(admin, f.workspace.id, {
          ...newAccount("gus", "guest"),
          channelIds: [outside.id],
        })
      ).status,
    ).toBe(201);
    // An adder can only give channels they can see.
    expect(
      (
        await call.add(admin, f.workspace.id, {
          ...newAccount("gwen", "guest"),
          channelIds: [project.id],
        })
      ).status,
    ).toBe(400);
    await call.call(admin, `/api/conversations/${lobby.id}/join`, "POST");
    const gus = (await call.users(admin)).find(
      (u) => u.email === "gus@example.com",
    )!;
    expect(gus.workspaces).toEqual({ [f.workspace.id]: "guest" });
    const g = await login(f.runtime, gus.email);
    expect((await call.conversations(g)).map((c) => c.id)).toEqual([
      outside.id,
    ]);
    // Presence too: Alice is online, but the guest doesn't see her.
    const stream = await request(f.runtime, "/api/events", { cookie: a });
    const reader = stream.body!.getReader();
    await reader.read();
    expect((await call.call(g, "/api/presence")).body.userIds).toEqual([]);
    expect((await call.call(admin, "/api/presence")).body.userIds).toContain(
      alice.id,
    );
    await reader.cancel();
    expect((await call.users(g)).map((u) => u.id).sort()).toEqual(
      [f.admin.id, gus.id].sort(),
    );
    expect((await call.call(g, `/api/conversations/${lobby.id}`)).status).toBe(
      404,
    );
    expect(
      (await call.call(g, `/api/conversations/${lobby.id}/join`, "POST"))
        .status,
    ).toBe(404);
    expect(
      (await call.call(g, "/api/conversations", "POST", { name: "guestroom" }))
        .status,
    ).toBe(403);
    expect(
      (await call.call(g, "/api/dms", "POST", { userIds: [alice.id] })).status,
    ).toBe(400);
    const dm = await call.call(g, "/api/dms", "POST", {
      userIds: [f.admin.id],
    });
    expect(dm.status).toBe(201);
    // Only owners and admins give guests access to channels.
    const addGuest = (cookie: string, id: string) =>
      call.call(cookie, `/api/conversations/${id}/members`, "POST", {
        userIds: [gus.id],
      });
    expect((await addGuest(a, project.id)).status).toBe(403);
    expect(
      (
        await call.call(a, "/api/conversations", "POST", {
          name: "with-guest",
          memberIds: [gus.id],
        })
      ).status,
    ).toBe(403);
    expect((await addGuest(admin, lobby.id)).status).toBe(200);
    expect((await call.conversations(g)).map((c) => c.id).sort()).toEqual(
      [outside.id, lobby.id, dm.body.conversation.id].sort(),
    );
    expect(
      (
        await call.call(
          a,
          `/api/conversations/${lobby.id}/members/${gus.id}`,
          "PATCH",
          {
            role: "manager",
          },
        )
      ).status,
    ).toBe(400);
    // Someone made a guest stops managing channels.
    expect(
      (await call.conversations(a)).find((c) => c.id === project.id)!
        .managerIds,
    ).toEqual([alice.id]);
    expect(
      (await call.role(admin, f.workspace.id, alice.id, "guest")).status,
    ).toBe(200);
    const after = await call.conversations(a);
    expect(after.find((c) => c.id === project.id)!.managerIds).toEqual([]);
    expect(after.map((c) => c.id).sort()).toEqual(
      [project.id, lobby.id].sort(),
    );
  } finally {
    f.cleanup();
  }
});

test("the directory returns conversations, people and workspaces in one snapshot", async () => {
  const f = await fixture();
  try {
    const call = api(f.runtime);
    const admin = await login(f.runtime);
    const alice = await user(f.runtime, admin, "alice");
    const a = await login(f.runtime, alice.email);
    await call.create(admin, "Beta");
    await channel(f.runtime, a, { name: "alpha" });
    for (const cookie of [admin, a]) {
      const directory = (await call.call(cookie, "/api/directory")).body;
      expect(directory).toEqual({
        conversations: await call.conversations(cookie),
        users: await call.users(cookie),
        ...(await call.workspaces(cookie)),
      });
    }
  } finally {
    f.cleanup();
  }
});
