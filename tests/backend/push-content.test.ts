import { expect, test } from "bun:test";
import { clip, notificationText, plainText } from "../../backend/push-content";
import type { Message } from "../../shared/types";
import { channel, fixture, login, request, user } from "./helpers";

test("plain text keeps words and mentions, not Markdown syntax", () => {
  expect(plainText("**Ship** it _today_, `now`!")).toBe("Ship it today, now!");
  expect(
    plainText("Hi @[Alice B](mention:0b6d8c1a-3f2e-4a5b-9c7d-1e2f3a4b5c6d)"),
  ).toBe("Hi @Alice B");
  expect(
    plainText("See [the docs](https://example.org) and ![chart](x.png)"),
  ).toBe("See the docs and chart");
  expect(plainText("First\n\nSecond line\nsame paragraph")).toBe(
    "First\nSecond line same paragraph",
  );
  expect(plainText("- one\n- two\n\n> quoted")).toBe("one\ntwo\nquoted");
  expect(plainText("```js\nconst x = 1;\n```")).toBe("const x = 1;");
  expect(plainText("")).toBe("");
  expect(clip("abcdef", 4)).toBe("abc…");
  expect(clip("😀😀😀😀😀", 3)).toBe("😀😀…");
  expect(clip("short", 10)).toBe("short");
});

test("notifications name the conversation as each recipient sees it", async () => {
  const f = await fixture();
  const { runtime } = f;
  try {
    const admin = await login(runtime);
    const alice = await user(runtime, admin, "alice");
    const bob = await user(runtime, admin, "bob");
    const room = await channel(runtime, admin, {
      name: "shipping",
      memberIds: [alice.id, bob.id],
    });
    const dm = async (userIds: string[]) =>
      (
        await (
          await request(runtime, "/api/dms", {
            method: "POST",
            cookie: admin,
            body: { userIds },
          })
        ).json()
      ).conversation.id as string;
    const pair = await dm([alice.id]);
    const group = await dm([alice.id, bob.id]);
    const author = {
      ...f.admin,
      name: "Administrator",
    } as unknown as Message["author"];
    const message = (conversationId: string, extra: Partial<Message> = {}) =>
      ({
        id: crypto.randomUUID(),
        conversationId,
        author,
        markdown: "Are we **shipping** today?",
        attachments: [],
        reactions: [],
        mentionIds: [],
        pinned: false,
        replyCount: 0,
        createdAt: new Date().toISOString(),
        editedAt: null,
        ...extra,
      }) as Message;
    const text = (
      m: Message,
      kind: "message" | "ring" | "huddle" = "message",
    ) => notificationText(runtime.store, m, alice.id, kind);

    expect(text(message(room.id))).toEqual({
      title: "#shipping",
      body: "Administrator: Are we shipping today?",
    });
    expect(text(message(pair))).toEqual({
      title: "Administrator",
      body: "Are we shipping today?",
    });
    const others = runtime.store
      .memberIds(group)
      .filter((id) => id !== alice.id)
      .map((id) => (id === bob.id ? "bob" : "Administrator"))
      .join(", ");
    expect(text(message(group))).toEqual({
      title: others,
      body: "Administrator: Are we shipping today?",
    });
    const root = crypto.randomUUID();
    expect(
      text(message(room.id, { threadOnly: true, threadRootId: root })).title,
    ).toBe("Thread in #shipping");
    expect(
      text(message(pair, { threadOnly: true, threadRootId: root })).title,
    ).toBe("Thread with Administrator");
    // Replies also sent to the conversation read like any message.
    expect(text(message(room.id, { threadRootId: root })).title).toBe(
      "#shipping",
    );
    const huddle = { markdown: "", huddle: true };
    expect(text(message(pair, huddle), "ring")).toEqual({
      title: "Administrator",
      body: "Administrator started a huddle",
      caller: "Administrator",
    });
    expect(text(message(group, huddle), "ring")).toEqual({
      title: others,
      body: "Administrator started a huddle",
      caller: `Huddle with ${others}`,
    });
    expect(text(message(room.id, huddle), "huddle")).toEqual({
      title: "#shipping",
      body: "Administrator started a huddle",
    });
    const file = (name: string) => ({
      id: crypto.randomUUID(),
      name,
      size: 1,
      type: "application/pdf",
      url: "/x",
    });
    expect(
      text(message(pair, { markdown: "", attachments: [file("report.pdf")] }))
        .body,
    ).toBe("📎 report.pdf");
    expect(
      text(message(pair, { markdown: "", attachments: [file("a"), file("b")] }))
        .body,
    ).toBe("📎 2 files");
    expect(text(message(pair, { markdown: "", giphyId: "abc" })).body).toBe(
      "GIF",
    );
    const long = text(message(pair, { markdown: "word ".repeat(400) })).body;
    expect(Array.from(long)).toHaveLength(1000);
    expect(long.endsWith("…")).toBe(true);
  } finally {
    f.cleanup();
  }
});
