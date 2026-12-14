import type { Hono } from "hono";
import type { Message } from "../shared/types";
import { type AppEnv, fail } from "./security";
import type { MessageRow, Store } from "./store";

// Keep the direct parent for quotes (including the existing ON DELETE SET NULL),
// but resolve the root independently. A v2 reply whose parent was already
// deleted is the earliest known root for its own descendants.
export const threadSchema = `
  ALTER TABLE message_replies ADD COLUMN root_id TEXT REFERENCES messages(id);
  ALTER TABLE message_replies ADD COLUMN message_seq INTEGER;

  WITH RECURSIVE tree(root, child, seq, room) AS (
    SELECT p.id, m.id, m.seq, m.conversation_id
    FROM message_replies r
    JOIN messages m ON m.id = r.message_id
    JOIN messages p ON p.id = r.parent_id AND p.conversation_id = m.conversation_id
    LEFT JOIN message_replies ancestor ON ancestor.message_id = p.id
    WHERE ancestor.parent_id IS NULL
    UNION ALL
    SELECT tree.root, m.id, m.seq, tree.room
    FROM tree
    JOIN message_replies r ON r.parent_id = tree.child
    JOIN messages m ON m.id = r.message_id AND m.conversation_id = tree.room
  )
  UPDATE message_replies SET root_id = tree.root, message_seq = tree.seq
    FROM tree WHERE message_id = tree.child;

  CREATE INDEX replies_thread ON message_replies(root_id, message_seq);
  CREATE TRIGGER index_reply AFTER INSERT ON message_replies
  WHEN NEW.parent_id IS NOT NULL
  BEGIN
    UPDATE message_replies SET
      root_id = COALESCE((SELECT root_id FROM message_replies WHERE message_id = NEW.parent_id), NEW.parent_id),
      message_seq = (SELECT seq FROM messages WHERE id = NEW.message_id)
    WHERE message_id = NEW.message_id;
  END;
`;

// A thread-only reply stays in its thread, out of the conversation history.
// Every reply before version 4 was also posted to the conversation, so
// existing replies keep showing there.
export const threadVisibilitySchema = `
  ALTER TABLE message_replies ADD COLUMN thread_only INTEGER NOT NULL DEFAULT 0;
`;

// The conversation history, its unread and mention counts leave out
// thread-only replies. `alias` names the messages table in the query.
export const inConversation = (alias: string) =>
  `NOT EXISTS (SELECT 1 FROM message_replies thread_only_reply
    WHERE thread_only_reply.message_id=${alias}.id AND thread_only_reply.thread_only=1)`;

function replyRoot(store: Store, id: string) {
  return store.db
    .query<{ root_id: string | null }, [string]>(
      "SELECT root_id FROM message_replies WHERE message_id=?",
    )
    .get(id)?.root_id;
}

export function threadInfo(
  store: Store,
  messageId: string,
): { threadRootId?: string; replyCount: number; threadOnly?: boolean } {
  const reply = store.db
    .query<{ root_id: string | null; thread_only: number }, [string]>(
      "SELECT root_id, thread_only FROM message_replies WHERE message_id=?",
    )
    .get(messageId);
  if (reply?.root_id)
    return {
      threadRootId: reply.root_id,
      replyCount: 0,
      ...(reply.thread_only ? { threadOnly: true } : {}),
    };
  return store.db
    .query<{ replyCount: number }, [string]>(
      "SELECT count(*) AS replyCount FROM message_replies WHERE root_id=?",
    )
    .get(messageId)!;
}

// A link or jump to a thread-only reply opens the history at its thread root.
export function conversationAnchor(store: Store, message: MessageRow) {
  const rootId = store.db
    .query<{ root_id: string | null }, [string]>(
      "SELECT root_id FROM message_replies WHERE message_id=? AND thread_only=1",
    )
    .get(message.id)?.root_id;
  return (rootId && store.getMessage(rootId)) || message;
}

// A reply kept in its thread alerts the people following that thread: whoever
// started or answered it, and the members the reply mentions. Everyone else
// sees the root's reply count change without a notification.
export function threadAlertIds(store: Store, message: Message) {
  const ids = new Set(message.mentionIds);
  const rootId = message.threadRootId;
  if (rootId)
    for (const { author_id } of store.db
      .query<{ author_id: string }, [string, string]>(
        `SELECT author_id FROM messages WHERE id=?
         UNION SELECT m.author_id FROM message_replies r
         JOIN messages m ON m.id=r.message_id WHERE r.root_id=?`,
      )
      .all(rootId, rootId))
      ids.add(author_id);
  ids.delete(message.author.id);
  return [...ids].sort();
}

// Call inside the delete transaction, before removing the message. Deleting
// an intermediate reply only clears the previews of its immediate children.
// The promoted root anchors the thread in the conversation history, even if
// it was a thread-only reply.
export function promoteThreadRoot(store: Store, messageId: string) {
  const next = store.db
    .query<{ message_id: string }, [string]>(
      "SELECT message_id FROM message_replies WHERE root_id=? ORDER BY message_seq LIMIT 1",
    )
    .get(messageId)?.message_id;
  if (next)
    store.db
      .query(
        `UPDATE message_replies SET
           root_id=CASE WHEN message_id=? THEN NULL ELSE ? END,
           thread_only=CASE WHEN message_id=? THEN 0 ELSE thread_only END
         WHERE root_id=?`,
      )
      .run(next, next, next, messageId);
  return next;
}

export function registerThreads(app: Hono<AppEnv>, store: Store) {
  app.get("/api/messages/:id/thread", (c) => {
    const message = store.getMessage(c.req.param("id"));
    if (!message || !store.isMember(message.conversation_id, c.get("user").id))
      return fail(404, "Thread not found");
    const rootId = replyRoot(store, message.id);
    const root = rootId ? store.getMessage(rootId) : message;
    if (!root || root.conversation_id !== message.conversation_id)
      return fail(404, "Thread not found");

    const raw = c.req.query("limit") ?? "50";
    const limit = Number(raw);
    if (!/^\d+$/.test(raw) || limit < 1 || limit > 100)
      return fail(400, "Page limit must be between 1 and 100");
    let after = root.seq;
    const cursor = c.req.query("after");
    if (cursor !== undefined && cursor !== root.id) {
      const reply = store.getMessage(cursor);
      if (
        !reply ||
        reply.conversation_id !== root.conversation_id ||
        replyRoot(store, cursor) !== root.id
      )
        return fail(400, "Invalid thread cursor");
      after = reply.seq;
    }

    const rows = store.db
      .query<MessageRow, [string, number, string, number]>(
        `SELECT m.* FROM message_replies r JOIN messages m ON m.seq = r.message_seq
         WHERE r.root_id = ? AND r.message_seq > ? AND m.conversation_id = ?
         ORDER BY r.message_seq LIMIT ?`,
      )
      .all(root.id, after, root.conversation_id, limit + 1);
    return c.json({
      root: store.message(root),
      messages: rows.slice(0, limit).map((row) => store.message(row)),
      hasMore: rows.length > limit,
    });
  });
}
