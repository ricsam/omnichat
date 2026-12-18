import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import type { Conversation } from "../../shared/types";
import { channel, fixture, login, request, user } from "./helpers";

type Runtime = Awaited<ReturnType<typeof fixture>>["runtime"];

function client(runtime: Runtime) {
  const call = async (
    cookie: string,
    path: string,
    method = "GET",
    body?: unknown,
  ) => {
    const response = await request(runtime, path, { method, cookie, body });
    return {
      status: response.status,
      body: (await response.json()) as Record<string, any>,
    };
  };
  const conversation = async (cookie: string, id: string) =>
    (await call(cookie, `/api/conversations/${id}`)).body
      .conversation as Conversation;
  return {
    call,
    conversation,
    patch: (cookie: string, id: string, body: object) =>
      call(cookie, `/api/conversations/${id}`, "PATCH", body),
    post: (cookie: string, id: string, body: object) =>
      call(cookie, `/api/conversations/${id}/messages`, "POST", body),
  };
}

// The next SSE frame that isn't presence.
async function nextEvent(reader: ReadableStreamDefaultReader<Uint8Array>) {
  while (true) {
    const text = new TextDecoder().decode((await reader.read()).value);
    if (!text.includes("presence.changed")) return text;
  }
}

test("channel names follow Slack's rules and are unique in their workspace", async () => {
  const f = await fixture();
  try {
    const { call, patch } = client(f.runtime);
    const admin = await login(f.runtime);
    const create = (name: string, workspaceId?: string) =>
      call(admin, "/api/conversations", "POST", { name, workspaceId });
    for (const name of ["", "  ", "!!!", "a".repeat(81)])
      expect((await create(name)).status).toBe(400);
    // Names are made lowercase, spaces become hyphens and other characters
    // go, as Slack's clients do: apps from before these rules send any text.
    for (const [name, made] of [
      ["Team  updates ", "team-updates"],
      ["Café Ops!", "café-ops"],
      ["ops_2", "ops_2"],
      ["a".repeat(80), "a".repeat(80)],
    ]) {
      const created = await create(name!);
      expect(created.status).toBe(201);
      expect(created.body.conversation.name).toBe(made);
    }
    expect((await create("OPS_2")).status).toBe(409);
    const beta = (
      await call(admin, "/api/workspaces", "POST", { name: "Beta" })
    ).body.workspace;
    expect((await create("ops_2", beta.id)).status).toBe(201);
    // Beta starts with #general, so its name is taken there.
    expect((await create("general", beta.id)).status).toBe(409);
    // A name from before the rules counts as what it would become today.
    const legacy = (await create("legacy-placeholder")).body.conversation;
    f.runtime.store.db
      .query("UPDATE conversations SET name='Team Chat' WHERE id=?")
      .run(legacy.id);
    expect((await create("team chat")).status).toBe(409);
    expect(
      (await patch(admin, legacy.id, { name: "Team Chat" })).body.conversation
        .name,
    ).toBe("team-chat");
    const design = (await create("design")).body.conversation;
    const old = (await create("old")).body.conversation;
    await call(admin, `/api/conversations/${old.id}/archive`, "POST");
    expect((await patch(admin, design.id, { name: "ops_2" })).status).toBe(409);
    expect((await patch(admin, design.id, { name: "old" })).status).toBe(409);
    expect((await patch(admin, design.id, { name: "?" })).status).toBe(400);
    const renamed = await patch(admin, design.id, { name: "Design Team" });
    expect(renamed.status).toBe(200);
    expect(renamed.body.conversation.name).toBe("design-team");
  } finally {
    f.cleanup();
  }
});

test("channel managers, owners and admins manage a channel; members edit its topic", async () => {
  const f = await fixture();
  try {
    const { call, conversation, patch, post } = client(f.runtime);
    const admin = await login(f.runtime);
    const alice = await user(f.runtime, admin, "alice");
    const bob = await user(f.runtime, admin, "bob");
    const carol = await user(f.runtime, admin, "carol");
    const a = await login(f.runtime, alice.email);
    const b = await login(f.runtime, bob.email);
    const c = await login(f.runtime, carol.email);
    const design = await channel(f.runtime, a, { name: "design" });
    expect(design.managerIds).toEqual([alice.id]);
    await call(b, `/api/conversations/${design.id}/join`, "POST");

    const events = await request(f.runtime, "/api/events", { cookie: c });
    const reader = events.body!.getReader();
    await reader.read();

    // Any member edits the topic and description.
    const edited = await patch(b, design.id, {
      topic: "Ship the new onboarding",
      description: "Product design reviews",
    });
    expect(edited.status).toBe(200);
    expect(edited.body.conversation).toMatchObject({
      topic: "Ship the new onboarding",
      description: "Product design reviews",
    });
    // People outside a public channel hear about changes to it.
    expect(await nextEvent(reader)).toBe(
      'data: {"type":"conversations.changed"}\n\n',
    );
    for (const body of [
      { name: "design-2" },
      { private: true },
      { posting: "managers" },
      { defaultChannel: true },
    ])
      expect((await patch(b, design.id, body)).status).toBe(403);
    expect((await patch(c, design.id, { topic: "Not mine" })).status).toBe(403);

    // Posting limited to managers: others can still reply in threads.
    expect((await patch(a, design.id, { posting: "managers" })).status).toBe(
      200,
    );
    const announcement = await post(a, design.id, {
      markdown: "Kickoff at 10",
    });
    expect(announcement.status).toBe(201);
    expect((await post(b, design.id, { markdown: "Me too" })).status).toBe(403);
    expect(
      (
        await post(b, design.id, {
          markdown: "See you there",
          replyToId: announcement.body.message.id,
          threadOnly: true,
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await post(b, design.id, {
          markdown: "Also to the channel",
          replyToId: announcement.body.message.id,
        })
      ).status,
    ).toBe(403);
    await call(admin, `/api/conversations/${design.id}/join`, "POST");
    expect(
      (await post(admin, design.id, { markdown: "Admins post" })).status,
    ).toBe(201);

    // Managers promote others; owners and admins manage without being managers.
    expect(
      (
        await call(
          b,
          `/api/conversations/${design.id}/members/${bob.id}`,
          "PATCH",
          {
            role: "manager",
          },
        )
      ).status,
    ).toBe(403);
    const promoted = await call(
      a,
      `/api/conversations/${design.id}/members/${bob.id}`,
      "PATCH",
      { role: "manager" },
    );
    expect(promoted.body.conversation.managerIds.sort()).toEqual(
      [alice.id, bob.id].sort(),
    );
    expect((await patch(b, design.id, { name: "design-crew" })).status).toBe(
      200,
    );
    expect(
      (
        await call(
          c,
          `/api/conversations/${design.id}/members/${carol.id}`,
          "PATCH",
          {
            role: "manager",
          },
        )
      ).status,
    ).toBe(403);

    // Default channels: owners and admins choose them, new members join them.
    expect((await patch(a, design.id, { defaultChannel: true })).status).toBe(
      403,
    );
    expect(
      (await patch(admin, design.id, { defaultChannel: true })).body
        .conversation.defaultChannel,
    ).toBe(true);
    const dan = await user(f.runtime, admin, "dan");
    const d = await login(f.runtime, dan.email);
    expect((await conversation(d, design.id)).joined).toBe(true);

    // Managers make a channel private; only owners make it public again.
    const hidden = await patch(a, design.id, { private: true });
    expect(hidden.body.conversation).toMatchObject({
      private: true,
      defaultChannel: false,
    });
    expect(await nextEvent(reader)).toBe(
      'data: {"type":"conversations.changed"}\n\n',
    );
    await reader.cancel();
    expect((await call(c, `/api/conversations/${design.id}`)).status).toBe(404);
    expect(
      (await call(c, "/api/conversations")).body.conversations.some(
        (x: Conversation) => x.id === design.id,
      ),
    ).toBe(false);
    expect((await patch(a, design.id, { private: false })).status).toBe(403);
    expect(
      (await patch(admin, design.id, { private: false })).body.conversation
        .private,
    ).toBe(false);
    expect(
      (await patch(admin, design.id, { private: true, defaultChannel: true }))
        .status,
    ).toBe(400);
    // DMs have no channel settings.
    const dm = (await call(a, "/api/dms", "POST", { userIds: [bob.id] })).body
      .conversation;
    expect((await patch(a, dm.id, { topic: "Hi" })).status).toBe(400);
  } finally {
    f.cleanup();
  }
});

test("archived channels keep their members and history read-only until unarchived", async () => {
  const f = await fixture();
  try {
    const { call, conversation, patch, post } = client(f.runtime);
    const admin = await login(f.runtime);
    const alice = await user(f.runtime, admin, "alice");
    const bob = await user(f.runtime, admin, "bob");
    const a = await login(f.runtime, alice.email);
    const b = await login(f.runtime, bob.email);
    const room = await channel(f.runtime, a, { name: "launch" });
    await call(b, `/api/conversations/${room.id}/join`, "POST");
    const message = (await post(a, room.id, { markdown: "Launch day" })).body
      .message;
    await patch(admin, room.id, { defaultChannel: true });

    // Any member archives by default.
    const archived = await call(
      b,
      `/api/conversations/${room.id}/archive`,
      "POST",
    );
    expect(archived.status).toBe(200);
    expect(archived.body.conversation).toMatchObject({
      archived: true,
      defaultChannel: false,
      joined: true,
      memberIds: [alice.id, bob.id].sort(),
    });
    expect(archived.body.conversation.archivedAt).toBeTruthy();
    expect(
      (await call(b, `/api/conversations/${room.id}/archive`, "POST")).status,
    ).toBe(409);
    const form = new FormData();
    form.append("file", new File(["x"], "x.txt", { type: "text/plain" }));
    for (const [method, path, body] of [
      ["POST", `/api/conversations/${room.id}/messages`, { markdown: "Hi" }],
      ["PUT", `/api/messages/${message.id}/reactions`, { emoji: "🎉" }],
      ["PATCH", `/api/messages/${message.id}`, { markdown: "Edited" }],
      ["DELETE", `/api/messages/${message.id}`],
      ["PUT", `/api/messages/${message.id}/pin`],
      ["PUT", `/api/conversations/${room.id}/typing`, { typing: true }],
      ["PATCH", `/api/conversations/${room.id}`, { topic: "New" }],
      [
        "POST",
        `/api/conversations/${room.id}/members`,
        { userIds: [f.admin.id] },
      ],
    ] as const)
      expect((await call(a, path, method, body)).status).toBe(403);
    expect(
      (
        await request(f.runtime, `/api/conversations/${room.id}/uploads`, {
          method: "POST",
          cookie: a,
          body: form,
        })
      ).status,
    ).toBe(403);
    expect(
      (await call(admin, `/api/conversations/${room.id}/join`, "POST")).status,
    ).toBe(403);
    // Members still read the history and keep their saved messages.
    expect(
      (await call(a, `/api/conversations/${room.id}/messages`)).body.messages
        .length,
    ).toBe(1);
    expect(
      (await call(a, `/api/messages/${message.id}/save`, "PUT")).status,
    ).toBe(200);

    const unarchived = await call(
      a,
      `/api/conversations/${room.id}/unarchive`,
      "POST",
    );
    expect(unarchived.body.conversation).toMatchObject({
      archived: false,
      archivedAt: null,
      defaultChannel: false,
    });
    expect(
      (await call(a, `/api/conversations/${room.id}/unarchive`, "POST")).status,
    ).toBe(409);

    // With archiving limited to admins, only managers, owners and admins can.
    await call(admin, `/api/workspaces/${f.workspace.id}`, "PATCH", {
      channelArchiving: "admins",
    });
    expect(
      (await call(b, `/api/conversations/${room.id}/archive`, "POST")).status,
    ).toBe(403);
    expect(
      (await call(a, `/api/conversations/${room.id}/archive`, "POST")).status,
    ).toBe(200);
    expect((await conversation(b, room.id)).archived).toBe(true);
    expect(
      (await call(b, `/api/conversations/${room.id}/unarchive`, "POST")).status,
    ).toBe(403);
    expect(
      (await call(admin, `/api/conversations/${room.id}/unarchive`, "POST"))
        .status,
    ).toBe(200);
  } finally {
    f.cleanup();
  }
});

test("people add, remove and leave channel members as Slack allows", async () => {
  const f = await fixture();
  try {
    const { call, conversation } = client(f.runtime);
    const admin = await login(f.runtime);
    const alice = await user(f.runtime, admin, "alice");
    const bob = await user(f.runtime, admin, "bob");
    const carol = await user(f.runtime, admin, "carol");
    const a = await login(f.runtime, alice.email);
    const b = await login(f.runtime, bob.email);
    const c = await login(f.runtime, carol.email);
    const room = await channel(f.runtime, a, { name: "plans" });
    const members = (cookie: string, id: string, userIds: string[]) =>
      call(cookie, `/api/conversations/${id}/members`, "POST", { userIds });
    const remove = (cookie: string, id: string, userId: string) =>
      call(cookie, `/api/conversations/${id}/members/${userId}`, "DELETE");

    // Members who aren't guests add people from the workspace.
    expect((await members(c, room.id, [carol.id])).status).toBe(403);
    await call(b, `/api/conversations/${room.id}/join`, "POST");
    const added = await members(b, room.id, [carol.id]);
    expect(added.body.conversation.memberIds).toContain(carol.id);
    const outsider = (
      await call(admin, "/api/workspaces", "POST", { name: "Beta" })
    ).body.workspace;
    const stranger = (
      await call(admin, `/api/workspaces/${outsider.id}/members`, "POST", {
        email: "stranger@example.com",
        name: "Stranger",
        password: "test-only-password-1234",
        role: "member",
      })
    ).body.member;
    expect((await members(b, room.id, [stranger.id])).status).toBe(400);
    // Owners and admins add people to public channels they aren't in.
    const dan = await user(f.runtime, admin, "dan");
    expect((await members(admin, room.id, [dan.id])).status).toBe(200);

    // Public channels: managers, owners and admins remove people.
    const events = await request(f.runtime, "/api/events", { cookie: c });
    const reader = events.body!.getReader();
    await reader.read();
    expect((await remove(b, room.id, carol.id)).status).toBe(403);
    expect((await remove(a, room.id, carol.id)).status).toBe(200);
    expect(await nextEvent(reader)).toBe(
      'data: {"type":"conversations.changed"}\n\n',
    );
    await reader.cancel();
    expect((await conversation(c, room.id)).joined).toBe(false);
    expect((await remove(a, room.id, carol.id)).status).toBe(404);
    expect((await remove(a, room.id, alice.id)).status).toBe(400);

    // Private channels: any member removes people; outsiders see nothing.
    const secret = await channel(f.runtime, a, {
      name: "secret",
      private: true,
      memberIds: [bob.id, carol.id],
    });
    expect((await remove(b, secret.id, carol.id)).status).toBe(200);
    expect(
      (await call(c, `/api/conversations/${secret.id}/messages`)).status,
    ).toBe(404);
    expect((await members(c, secret.id, [carol.id])).status).toBe(404);
    expect((await remove(admin, secret.id, bob.id)).status).toBe(404);

    // Leaving: channels only.
    expect(
      (await call(b, `/api/conversations/${secret.id}/leave`, "POST")).status,
    ).toBe(200);
    expect(
      (await call(b, `/api/conversations/${secret.id}/leave`, "POST")).status,
    ).toBe(404);
    expect(
      (await call(b, `/api/conversations/${room.id}/leave`, "POST")).status,
    ).toBe(200);
    expect(
      (await call(b, `/api/conversations/${room.id}/leave`, "POST")).status,
    ).toBe(400);
    const dm = (await call(a, "/api/dms", "POST", { userIds: [bob.id] })).body
      .conversation;
    expect(
      (await call(a, `/api/conversations/${dm.id}/leave`, "POST")).status,
    ).toBe(400);
    expect(
      (await call(c, `/api/conversations/${dm.id}/leave`, "POST")).status,
    ).toBe(404);
  } finally {
    f.cleanup();
  }
});

test("owners and admins delete channels with their messages and files", async () => {
  const f = await fixture();
  try {
    const { call, post } = client(f.runtime);
    const admin = await login(f.runtime);
    const alice = await user(f.runtime, admin, "alice");
    const a = await login(f.runtime, alice.email);
    const room = await channel(f.runtime, a, { name: "temporary" });
    const form = new FormData();
    form.append(
      "file",
      new File(["hello"], "notes.txt", { type: "text/plain" }),
    );
    const upload = await (
      await request(f.runtime, `/api/conversations/${room.id}/uploads`, {
        method: "POST",
        cookie: a,
        body: form,
      })
    ).json();
    const root = (
      await post(a, room.id, {
        markdown: "Unique zebra words",
        attachmentIds: [upload.attachment.id],
      })
    ).body.message;
    await post(a, room.id, {
      markdown: "A reply",
      replyToId: root.id,
      threadOnly: true,
    });
    await call(a, `/api/messages/${root.id}/pin`, "PUT");
    await call(a, `/api/messages/${root.id}/save`, "PUT");
    const file = f.runtime.store.filePath(upload.attachment.id, "original");
    expect(existsSync(file)).toBe(true);

    // Managers can't delete; owners and admins can.
    expect(
      (await call(a, `/api/conversations/${room.id}`, "DELETE")).status,
    ).toBe(403);
    expect(
      (await call(admin, `/api/conversations/${room.id}`, "DELETE")).status,
    ).toBe(200);
    expect((await call(a, `/api/conversations/${room.id}`)).status).toBe(404);
    expect(existsSync(file)).toBe(false);
    expect(
      f.runtime.store.db
        .query("SELECT COUNT(*) AS n FROM messages WHERE conversation_id=?")
        .get(room.id),
    ).toEqual({ n: 0 });
    expect((await call(a, "/api/saved/ids")).body.ids).toEqual([]);
    expect((await call(a, "/api/search?q=zebra")).body.messages).toEqual([]);

    // Private channels exist only for their members, admins included.
    const secret = await channel(f.runtime, a, {
      name: "secret",
      private: true,
    });
    expect(
      (await call(admin, `/api/conversations/${secret.id}`, "DELETE")).status,
    ).toBe(404);
    const dm = (await call(a, "/api/dms", "POST", { userIds: [f.admin.id] }))
      .body.conversation;
    expect(
      (await call(admin, `/api/conversations/${dm.id}`, "DELETE")).status,
    ).toBe(400);
  } finally {
    f.cleanup();
  }
});
