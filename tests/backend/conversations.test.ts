import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { channel, fixture, login, request, user } from "./helpers";

test("private channels, DMs and public history are membership scoped, with stable pagination", async () => {
  const f = await fixture();
  try {
    const admin = await login(f.runtime);
    const alice = await user(f.runtime, admin, "alice");
    const bob = await user(f.runtime, admin, "bob");
    const a = await login(f.runtime, alice.email);
    const b = await login(f.runtime, bob.email);
    const secret = await channel(f.runtime, a, { private: true });
    const publicChannel = await channel(f.runtime, a);
    for (const cookie of [admin, b]) {
      const listing = await (
        await request(f.runtime, "/api/conversations", { cookie })
      ).json();
      expect(
        listing.conversations.some((c: { id: string }) => c.id === secret.id),
      ).toBe(false);
      expect(
        listing.conversations.some(
          (c: { id: string }) => c.id === publicChannel.id,
        ),
      ).toBe(true);
      for (const id of [secret.id, publicChannel.id])
        expect(
          (
            await request(f.runtime, `/api/conversations/${id}/messages`, {
              cookie,
            })
          ).status,
        ).toBe(404);
      expect(
        (
          await request(f.runtime, `/api/conversations/${secret.id}/join`, {
            method: "POST",
            cookie,
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await request(f.runtime, `/api/conversations/${secret.id}/messages`, {
            method: "POST",
            cookie,
            body: { markdown: "intrusion" },
          })
        ).status,
      ).toBe(404);
    }
    const messages: { id: string }[] = [];
    for (let n = 0; n < 4; n++) {
      const response = await request(
        f.runtime,
        `/api/conversations/${publicChannel.id}/messages`,
        { method: "POST", cookie: a, body: { markdown: `message ${n}` } },
      );
      expect(response.status).toBe(201);
      messages.push((await response.json()).message);
    }
    const last = await (
      await request(
        f.runtime,
        `/api/conversations/${publicChannel.id}/messages?limit=2`,
        { cookie: a },
      )
    ).json();
    expect(last.messages.map((m: { id: string }) => m.id)).toEqual(
      messages.slice(2).map((m) => m.id),
    );
    expect(last.hasMore).toBe(true);
    const first = await (
      await request(
        f.runtime,
        `/api/conversations/${publicChannel.id}/messages?limit=2&before=${messages[2]!.id}`,
        { cookie: a },
      )
    ).json();
    expect(first.messages.map((m: { id: string }) => m.id)).toEqual(
      messages.slice(0, 2).map((m) => m.id),
    );
    expect(first.hasMore).toBe(false);
    expect(
      (
        await request(
          f.runtime,
          `/api/conversations/${secret.id}/messages?before=${messages[0]!.id}`,
          { cookie: a },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await request(
          f.runtime,
          `/api/conversations/${publicChannel.id}/messages?limit=999`,
          { cookie: a },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await request(f.runtime, `/api/messages/${messages[0]!.id}`, {
          method: "DELETE",
          cookie: admin,
        })
      ).status,
    ).toBe(404);
    await request(f.runtime, `/api/conversations/${publicChannel.id}/join`, {
      method: "POST",
      cookie: b,
    });
    expect(
      (
        await request(f.runtime, `/api/messages/${messages[0]!.id}`, {
          method: "PATCH",
          cookie: b,
          body: { markdown: "nope" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(f.runtime, `/api/messages/${messages[0]!.id}`, {
          method: "DELETE",
          cookie: b,
        })
      ).status,
    ).toBe(403);
    const edited = await request(
      f.runtime,
      `/api/messages/${messages[0]!.id}`,
      { method: "PATCH", cookie: a, body: { markdown: "edited" } },
    );
    expect((await edited.json()).message.editedAt).toBeTruthy();
    await request(f.runtime, `/api/conversations/${publicChannel.id}/join`, {
      method: "POST",
      cookie: admin,
    });
    expect(
      (
        await request(f.runtime, `/api/messages/${messages[0]!.id}`, {
          method: "DELETE",
          cookie: admin,
        })
      ).status,
    ).toBe(200);
    const dm = await (
      await request(f.runtime, "/api/dms", {
        method: "POST",
        cookie: a,
        body: { userIds: [bob.id] },
      })
    ).json();
    const reused = await (
      await request(f.runtime, "/api/dms", {
        method: "POST",
        cookie: b,
        body: { userIds: [alice.id, bob.id] },
      })
    ).json();
    expect(dm.conversation.id).toBe(reused.conversation.id);
    expect(dm.conversation.memberIds.sort()).toEqual([alice.id, bob.id].sort());
    expect(
      (
        await request(
          f.runtime,
          `/api/conversations/${dm.conversation.id}/messages`,
          { cookie: admin },
        )
      ).status,
    ).toBe(404);
    const group = await (
      await request(f.runtime, "/api/dms", {
        method: "POST",
        cookie: a,
        body: { userIds: [bob.id, f.admin.id] },
      })
    ).json();
    expect(group.conversation.id).not.toBe(dm.conversation.id);
    expect(group.conversation.memberIds).toHaveLength(3);
  } finally {
    f.cleanup();
  }
});

test("uploads are bounded, safely downloaded, uploader-bound and conversation-bound", async () => {
  const f = await fixture({ maxUploadBytes: 1024 });
  try {
    const admin = await login(f.runtime);
    const alice = await user(f.runtime, admin, "alice");
    const bob = await user(f.runtime, admin, "bob");
    const a = await login(f.runtime, alice.email);
    const b = await login(f.runtime, bob.email);
    const c = await channel(f.runtime, a, {
      private: true,
      memberIds: [bob.id],
    });
    const other = await channel(f.runtime, a, { private: true });
    const upload = async (size: number, cookie = a) => {
      const form = new FormData();
      form.append(
        "file",
        new File(["x".repeat(size)], '../evil".html', { type: "text/html" }),
      );
      return request(f.runtime, `/api/conversations/${c.id}/uploads`, {
        method: "POST",
        cookie,
        body: form,
      });
    };
    expect((await upload(1025)).status).toBe(413);
    expect((await upload(10, admin)).status).toBe(404);
    const uploaded = await upload(10);
    expect(uploaded.status).toBe(201);
    const attachment = (await uploaded.json()).attachment;
    expect(attachment.name).not.toContain("/");
    expect(
      (await request(f.runtime, attachment.url, { cookie: b })).status,
    ).toBe(404);
    expect(
      (await request(f.runtime, attachment.url, { cookie: admin })).status,
    ).toBe(404);
    expect((await request(f.runtime, attachment.url)).status).toBe(401);
    expect(
      (
        await request(f.runtime, `/api/conversations/${other.id}/messages`, {
          method: "POST",
          cookie: a,
          body: { markdown: "", attachmentIds: [attachment.id] },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(f.runtime, `/api/conversations/${c.id}/messages`, {
          method: "POST",
          cookie: b,
          body: { markdown: "stolen", attachmentIds: [attachment.id] },
        })
      ).status,
    ).toBe(400);
    const sent = await request(
      f.runtime,
      `/api/conversations/${c.id}/messages`,
      {
        method: "POST",
        cookie: a,
        body: { markdown: "", attachmentIds: [attachment.id] },
      },
    );
    expect(sent.status).toBe(201);
    const message = (await sent.json()).message;
    expect(message.attachments).toHaveLength(1);
    const download = await request(f.runtime, attachment.url, { cookie: b });
    expect(download.status).toBe(200);
    expect(download.headers.get("Content-Type")).toBe(
      "application/octet-stream",
    );
    expect(download.headers.get("Content-Disposition")).toStartWith(
      "attachment;",
    );
    expect(download.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(download.headers.get("Content-Security-Policy")).toContain(
      "sandbox",
    );
    expect(await download.text()).toBe("x".repeat(10));
    expect(
      (
        await request(f.runtime, `/api/conversations/${c.id}/messages`, {
          method: "POST",
          cookie: a,
          body: { markdown: "reuse", attachmentIds: [attachment.id] },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(f.runtime, `/api/messages/${message.id}`, {
          method: "DELETE",
          cookie: a,
        })
      ).status,
    ).toBe(200);
    expect(
      (await request(f.runtime, attachment.url, { cookie: a })).status,
    ).toBe(404);
    expect(
      (
        await request(f.runtime, "/api/files/..%2Fomnichat.sqlite", {
          cookie: a,
        })
      ).status,
    ).toBe(404);
  } finally {
    f.cleanup();
  }
});

test("LiveKit tokens are short-lived, signed and room-scoped for members only", async () => {
  const f = await fixture({
    livekit: {
      url: "wss://call.example.com",
      apiKey: "test-key",
      apiSecret: "test-only-livekit-secret-with-enough-length",
    },
  });
  try {
    const admin = await login(f.runtime);
    const alice = await user(f.runtime, admin, "alice");
    const a = await login(f.runtime, alice.email);
    const c = await channel(f.runtime, a, { private: true });
    expect(
      (
        await request(f.runtime, `/api/conversations/${c.id}/call`, {
          method: "POST",
          cookie: admin,
        })
      ).status,
    ).toBe(404);
    const response = await request(
      f.runtime,
      `/api/conversations/${c.id}/call`,
      { method: "POST", cookie: a },
    );
    const { token, room, url } = await response.json();
    const [header, payload, signature] = token.split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    expect(signature).toBe(
      createHmac("sha256", f.config.livekit!.apiSecret)
        .update(`${header}.${payload}`)
        .digest("base64url"),
    );
    expect(url).toBe(f.config.livekit!.url);
    expect(claims.sub).toBe(alice.id);
    expect(claims.video.room).toBe(room);
    expect(claims.video.roomJoin).toBe(true);
    expect(claims.video.roomAdmin).toBeUndefined();
    expect(claims.exp - claims.nbf).toBeLessThanOrEqual(300);
    const noCalls = f.config.livekit;
    f.config.livekit = undefined;
    expect(
      (
        await request(f.runtime, `/api/conversations/${c.id}/call`, {
          method: "POST",
          cookie: a,
        })
      ).status,
    ).toBe(503);
    f.config.livekit = noCalls;
  } finally {
    f.cleanup();
  }
});

test("SSE only emits scoped message events and closes revoked sessions", async () => {
  const f = await fixture();
  const controllers: AbortController[] = [];
  try {
    const admin = await login(f.runtime);
    const alice = await user(f.runtime, admin, "alice");
    const bob = await user(f.runtime, admin, "bob");
    const a = await login(f.runtime, alice.email);
    const b = await login(f.runtime, bob.email);
    const c = await channel(f.runtime, a, { private: true });
    const readers = [];
    for (const cookie of [a, b]) {
      const controller = new AbortController();
      controllers.push(controller);
      const response = await f.runtime.app.fetch(
        new Request(f.config.appUrl + "/api/events", {
          headers: { Cookie: cookie },
          signal: controller.signal,
        }),
      );
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain(
        '"ready"',
      );
      readers.push(reader);
    }
    expect(
      new TextDecoder().decode((await readers[0]!.read()).value),
    ).toContain('"presence.changed"');
    const sent = await request(
      f.runtime,
      `/api/conversations/${c.id}/messages`,
      { method: "POST", cookie: a, body: { markdown: "private message" } },
    );
    expect(sent.status).toBe(201);
    expect(
      new TextDecoder().decode((await readers[0]!.read()).value),
    ).toContain("private message");
    // A public marker arrives next for Bob: any leaked private event would be read first.
    f.runtime.hub.emit({ type: "conversations.changed" });
    expect(new TextDecoder().decode((await readers[1]!.read()).value)).toBe(
      'data: {"type":"conversations.changed"}\n\n',
    );
    await request(f.runtime, `/api/admin/users/${bob.id}`, {
      method: "PATCH",
      cookie: admin,
      body: { disabled: true },
    });
    expect((await readers[1]!.read()).done).toBe(true);
  } finally {
    controllers.forEach((c) => c.abort());
    f.cleanup();
  }
});

test("users can DM themselves, reusing one private conversation isolated from others", async () => {
  const f = await fixture();
  try {
    const admin = await login(f.runtime);
    const alice = await user(f.runtime, admin, "alice");
    const bob = await user(f.runtime, admin, "bob");
    const a = await login(f.runtime, alice.email);
    const b = await login(f.runtime, bob.email);

    expect(
      (
        await request(f.runtime, "/api/dms", {
          method: "POST",
          cookie: a,
          body: { userIds: [] },
        })
      ).status,
    ).toBe(400);

    const created = await request(f.runtime, "/api/dms", {
      method: "POST",
      cookie: a,
      body: { userIds: [alice.id] },
    });
    expect(created.status).toBe(201);
    const { conversation: selfDm } = await created.json();
    expect(selfDm.kind).toBe("dm");
    expect(selfDm.private).toBe(true);
    expect(selfDm.joined).toBe(true);
    expect(selfDm.memberIds).toEqual([alice.id]);

    for (const userIds of [[alice.id], [alice.id, alice.id]]) {
      const reused = await request(f.runtime, "/api/dms", {
        method: "POST",
        cookie: a,
        body: { userIds },
      });
      expect(reused.status).toBe(200);
      expect((await reused.json()).conversation.id).toBe(selfDm.id);
    }

    const withBob = await request(f.runtime, "/api/dms", {
      method: "POST",
      cookie: a,
      body: { userIds: [alice.id, bob.id] },
    });
    expect(withBob.status).toBe(201);
    const pair = (await withBob.json()).conversation;
    expect(pair.id).not.toBe(selfDm.id);
    expect(pair.memberIds.sort()).toEqual([alice.id, bob.id].sort());

    const bobSelf = await request(f.runtime, "/api/dms", {
      method: "POST",
      cookie: b,
      body: { userIds: [bob.id] },
    });
    expect(bobSelf.status).toBe(201);
    expect((await bobSelf.json()).conversation.id).not.toBe(selfDm.id);

    const sent = await request(
      f.runtime,
      `/api/conversations/${selfDm.id}/messages`,
      {
        method: "POST",
        cookie: a,
        body: {
          markdown: `Private checklist for @[alice](mention:${alice.id})`,
        },
      },
    );
    expect(sent.status).toBe(201);
    const { message } = await sent.json();
    expect(message.mentionIds).toEqual([alice.id]);

    const aliceRooms = await (
      await request(f.runtime, "/api/conversations", { cookie: a })
    ).json();
    const entry = aliceRooms.conversations.find(
      (c: { id: string }) => c.id === selfDm.id,
    );
    expect(entry).toMatchObject({
      id: selfDm.id,
      unreadCount: 0,
      mentionCount: 0,
    });

    const aliceSearch = await (
      await request(f.runtime, "/api/search?q=checklist", { cookie: a })
    ).json();
    expect(aliceSearch.messages.map((m: { id: string }) => m.id)).toEqual([
      message.id,
    ]);

    for (const cookie of [admin, b]) {
      const listing = await (
        await request(f.runtime, "/api/conversations", { cookie })
      ).json();
      expect(
        listing.conversations.some((c: { id: string }) => c.id === selfDm.id),
      ).toBe(false);
      expect(
        (
          await request(f.runtime, `/api/conversations/${selfDm.id}/messages`, {
            cookie,
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await request(f.runtime, `/api/conversations/${selfDm.id}/messages`, {
            method: "POST",
            cookie,
            body: { markdown: "nope" },
          })
        ).status,
      ).toBe(404);
      const search = await (
        await request(f.runtime, "/api/search?q=checklist", { cookie })
      ).json();
      expect(search.messages).toEqual([]);
    }
  } finally {
    f.cleanup();
  }
});
