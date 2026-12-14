import { describe, expect, test } from "bun:test";
import {
  applyMessageEvent,
  applyTimelineEvent,
  placeMessage,
  reconcileMessages,
} from "../../frontend/message-state";
import type { Message } from "../../shared/types";
const message = (
  id: string,
  markdown = id,
  conversationId = "channel",
): Message => ({
  id,
  markdown,
  conversationId,
  attachments: [],
  reactions: [],
  pinned: false,
  replyCount: 0,
  mentionIds: [],
  createdAt: new Date(0).toISOString(),
  editedAt: null,
  author: {
    id: "user",
    name: "User",
    email: "user@example.test",
    role: "member",
    disabled: false,
    createdAt: new Date(0).toISOString(),
  },
});
describe("message snapshot/live reconciliation", () => {
  test("does not duplicate own message echoed by the event stream", () => {
    expect(
      applyMessageEvent([message("one")], {
        type: "message.created",
        message: message("one"),
      }),
    ).toHaveLength(1);
  });
  test("an edit to older history is not appended to the latest page", () => {
    expect(
      applyMessageEvent([message("one")], {
        type: "message.updated",
        message: message("old"),
      }),
    ).toEqual([message("one")]);
  });
  test("replies reflect edits and deletes even when the parent is on a different page", () => {
    const reply = {
      ...message("reply"),
      replyTo: { id: "earlier", authorName: "User", excerpt: "hello" },
    };
    const edited = applyMessageEvent([reply], {
      type: "message.updated",
      message: message("earlier", "changed"),
    });
    expect(edited).toHaveLength(1);
    expect(edited[0].replyTo?.excerpt).toBe("changed");
    const reactions = [{ emoji: "🔥", userIds: ["me"] }];
    const snapshot = reconcileMessages(
      edited,
      [
        {
          type: "message.reactions",
          messageId: "reply",
          conversationId: "channel",
          reactions,
        },
        {
          type: "message.deleted",
          messageId: "earlier",
          conversationId: "channel",
        },
        {
          type: "message.reactions",
          messageId: "reply",
          conversationId: "elsewhere",
          reactions: [],
        },
      ],
      "channel",
    );
    expect(snapshot).toEqual([{ ...reply, replyTo: null, reactions }]);
  });
  test("in-flight snapshots cannot resurrect deletes or overwrite live edits/creates", () => {
    const events = [
      {
        type: "message.deleted" as const,
        conversationId: "channel",
        messageId: "one",
      },
      { type: "message.updated" as const, message: message("two", "edited") },
      { type: "message.created" as const, message: message("three") },
      {
        type: "message.created" as const,
        message: message("private", "private", "other"),
      },
    ];
    expect(
      reconcileMessages([message("one"), message("two")], events, "channel"),
    ).toEqual([message("two", "edited"), message("three")]);
  });
});

describe("thread-only replies in the conversation timeline", () => {
  const at = (id: string, minute: number): Message => ({
    ...message(id),
    createdAt: new Date(minute * 60_000).toISOString(),
  });
  const hidden: Message = {
    ...at("hidden", 5),
    threadRootId: "root",
    threadOnly: true,
  };
  test("live and in-flight creations stay out, while quotes of them still update", () => {
    const quote = {
      ...at("shared", 6),
      threadRootId: "root",
      replyTo: { id: "hidden", authorName: "User", excerpt: "hidden" },
    };
    const list = [at("root", 1), quote];
    expect(
      applyTimelineEvent(list, { type: "message.created", message: hidden }),
    ).toBe(list);
    expect(
      reconcileMessages(
        list,
        [
          { type: "message.created", message: hidden, alertIds: ["user"] },
          {
            type: "message.updated",
            message: { ...hidden, markdown: "edited" },
          },
        ],
        "channel",
      ),
    ).toEqual([
      at("root", 1),
      { ...quote, replyTo: { ...quote.replyTo, excerpt: "edited" } },
    ]);
    // The thread pane keeps every reply.
    expect(
      applyMessageEvent(list, { type: "message.created", message: hidden }),
    ).toEqual([...list, hidden]);
  });
  test("a promoted root is placed chronologically inside the loaded window only", () => {
    const list = [at("a", 1), at("b", 3), at("c", 9)];
    const promoted = {
      ...hidden,
      threadRootId: undefined,
      threadOnly: undefined,
    };
    const edges = { older: false, newer: false };
    expect(placeMessage(list, promoted, edges).map((m) => m.id)).toEqual([
      "a",
      "b",
      "hidden",
      "c",
    ]);
    expect(placeMessage(list, hidden, edges)).toBe(list);
    expect(placeMessage(list, at("b", 3), edges)).toBe(list);
    const late = at("late", 12);
    expect(placeMessage(list, late, edges).at(-1)).toBe(late);
    expect(placeMessage(list, late, { older: false, newer: true })).toBe(list);
    const early = at("early", 0);
    expect(placeMessage(list, early, edges)[0]).toBe(early);
    expect(placeMessage(list, early, { older: true, newer: false })).toBe(list);
    expect(placeMessage([], early, edges)).toEqual([early]);
  });
});
