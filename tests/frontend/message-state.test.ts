import { describe, expect, test } from "bun:test";
import {
  applyMessageEvent,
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
