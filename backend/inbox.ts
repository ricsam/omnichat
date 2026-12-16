import type { Hono } from "hono";
import { fromMarkdown } from "mdast-util-from-markdown";
import { z } from "zod";
import { mentionId } from "../shared/mentions";
import type { Message } from "../shared/types";
import type { Store } from "./store";
import type { RealtimeHub } from "./events";
import {
  fail,
  rateLimit,
  type AppContext,
  type AppEnv,
  type RateLimiter,
} from "./security";
import { idSchema, json } from "./validation";
import { notifyDevices, pushEnabled } from "./push";
import { inConversation, threadAlertIds } from "./threads";

// A read high-water mark cannot move backwards when two tabs race. Don't mark
// all existing history unread on upgrade or when joining a public channel.
export const inboxSchema = `
  ALTER TABLE members ADD COLUMN last_read_seq INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE members ADD COLUMN muted INTEGER NOT NULL DEFAULT 0;
  UPDATE members SET last_read_seq=COALESCE((SELECT max(seq) FROM messages WHERE conversation_id=members.conversation_id),0);
  CREATE TRIGGER member_read_start AFTER INSERT ON members BEGIN
    UPDATE members SET last_read_seq=COALESCE((SELECT max(seq) FROM messages WHERE conversation_id=new.conversation_id),0)
      WHERE user_id=new.user_id AND conversation_id=new.conversation_id;
  END;
  CREATE TABLE message_mentions (
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (message_id,user_id)
  );
  CREATE TABLE do_not_disturb (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    until_ms INTEGER NOT NULL
  );
`;

export function inboxFor(store: Store, conversationId: string, userId: string) {
  // In SQLite a lone min() also selects bare columns from that exact row.
  // Thread-only replies are not in the history, so they are never unread there.
  const row = store.db
    .query<
      {
        muted: number;
        count: number;
        mentions: number;
        first_id: string | null;
      },
      [string, string]
    >(
      `
    SELECT b.muted, COUNT(m.id) AS count, COUNT(t.message_id) AS mentions,
           MIN(m.seq), m.id AS first_id
    FROM members b LEFT JOIN messages m ON m.conversation_id=b.conversation_id
      AND m.seq>b.last_read_seq AND m.author_id<>b.user_id AND ${inConversation("m")}
    LEFT JOIN message_mentions t ON t.message_id=m.id AND t.user_id=b.user_id
    WHERE b.conversation_id=? AND b.user_id=?
  `,
    )
    .get(conversationId, userId)!;
  return {
    muted: Boolean(row.muted),
    unreadCount: row.count,
    mentionCount: row.mentions,
    firstUnreadId: row.first_id ?? undefined,
  };
}

export function mentionIds(store: Store, id: string) {
  return store.db
    .query<{ user_id: string }, [string]>(
      "SELECT user_id FROM message_mentions WHERE message_id=? ORDER BY user_id",
    )
    .all(id)
    .map((m) => m.user_id);
}

// Markdown parsing, instead of a text regex, prevents code examples, escaped
// links or image alt text from pinging people. Called inside the write transaction.
export function indexMentions(
  store: Store,
  conversationId: string,
  id: string,
  markdown: string,
) {
  store.db.query("DELETE FROM message_mentions WHERE message_id=?").run(id);
  if (!markdown.includes("mention:")) return;
  const ids = new Set<string>();
  const stack = [fromMarkdown(markdown).children];
  while (stack.length) {
    const nodes = stack.pop()!;
    for (const [i, node] of nodes.entries()) {
      if ("children" in node) stack.push(node.children);
      if (node.type !== "link") continue;
      const previous = nodes[i - 1];
      const target = mentionId(node.url);
      if (target && previous?.type === "text" && previous.value.endsWith("@"))
        ids.add(target);
    }
  }
  if (ids.size > 50) return fail(400, "Too many mentions");
  for (const target of ids) {
    if (
      !store.isMember(conversationId, target) ||
      store.getUser(target)?.disabled
    )
      return fail(400, "Mention a current member of this conversation");
    store.db
      .query("INSERT INTO message_mentions(message_id,user_id) VALUES(?,?)")
      .run(id, target);
  }
}

export function publishMessage(
  store: Store,
  hub: RealtimeHub,
  message: Message,
) {
  // Every member receives the event so open threads stay current, but a
  // thread-only reply names the few members it should alert.
  const alertIds = message.threadOnly
    ? threadAlertIds(store, message)
    : undefined;
  hub.emit(
    { type: "message.created", message, ...(alertIds && { alertIds }) },
    message.conversationId,
  );
  if (!pushEnabled(store.config)) return;
  // Push is a best-effort side effect. Never let provider failures roll back or
  // report a failed send after a message is committed. Members only count
  // while they're in the conversation's workspace.
  const recipients = store.db
    .query<{ user_id: string }, [string, string, number]>(
      `
    SELECT m.user_id FROM members m JOIN users u ON u.id=m.user_id
    JOIN conversations c ON c.id=m.conversation_id
    JOIN workspace_members w ON w.workspace_id=c.workspace_id AND w.user_id=m.user_id
    LEFT JOIN do_not_disturb d ON d.user_id=m.user_id
    WHERE m.conversation_id=? AND m.user_id<>? AND m.muted=0 AND u.disabled=0
      AND (d.until_ms IS NULL OR d.until_ms<=?)
  `,
    )
    .all(message.conversationId, message.author.id, Date.now())
    .map((r) => r.user_id)
    .filter((id) => !alertIds || alertIds.includes(id));
  if (recipients.length)
    void notifyDevices(store, message, recipients).catch(() =>
      console.warn("Unable to deliver notifications"),
    );
}

export function registerInbox(
  app: Hono<AppEnv>,
  store: Store,
  hub: RealtimeHub,
  limiter: RateLimiter,
) {
  function member(c: AppContext, id: string) {
    const user = c.get("user").id;
    if (!store.isMember(id, user) || store.getUser(user)?.disabled)
      return fail(404, "Conversation not found");
    return user;
  }
  const changed = (userId: string) =>
    hub.emitTo(userId, { type: "inbox.changed" });
  app.put("/api/conversations/:id/read", async (c) => {
    const { messageId } = await json(
      c,
      z.object({ messageId: idSchema }).strict(),
    );
    const id = c.req.param("id");
    const user = member(c, id);
    const target = store.getMessage(messageId);
    if (target?.conversation_id !== id) return fail(400, "Invalid read cursor");
    const { changes } = store.db
      .query(
        "UPDATE members SET last_read_seq=? WHERE conversation_id=? AND user_id=? AND last_read_seq<?",
      )
      .run(target.seq, id, user, target.seq);
    if (changes) changed(user);
    return c.json({ ok: true });
  });
  app.put("/api/conversations/:id/mute", async (c) => {
    const { muted } = await json(c, z.object({ muted: z.boolean() }).strict());
    const id = c.req.param("id");
    const user = member(c, id);
    store.db
      .query("UPDATE members SET muted=? WHERE conversation_id=? AND user_id=?")
      .run(Number(muted), id, user);
    changed(user);
    return c.json({ ok: true });
  });
  app.get("/api/me/notifications", (c) => {
    const dnd = store.db
      .query<{ until_ms: number }, [string]>(
        "SELECT until_ms FROM do_not_disturb WHERE user_id=?",
      )
      .get(c.get("user").id);
    return c.json({
      dndUntil:
        dnd && dnd.until_ms > Date.now()
          ? new Date(dnd.until_ms).toISOString()
          : null,
    });
  });
  app.put("/api/me/notifications", async (c) => {
    const { dndUntil } = await json(
      c,
      z
        .object({ dndUntil: z.iso.datetime({ offset: true }).nullable() })
        .strict(),
    );
    const userId = c.get("user").id;
    const until = dndUntil ? Date.parse(dndUntil) : 0;
    if (until > Date.now())
      store.db
        .query(
          "INSERT INTO do_not_disturb(user_id,until_ms) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET until_ms=excluded.until_ms",
        )
        .run(userId, until);
    else
      store.db.query("DELETE FROM do_not_disturb WHERE user_id=?").run(userId);
    changed(userId);
    return c.json({
      dndUntil: until > Date.now() ? new Date(until).toISOString() : null,
    });
  });
  app.get("/api/presence", (c) => {
    // Only people who share a workspace see each other's presence.
    const coworkers = new Set(store.coworkerIds(c.get("user").id));
    return c.json({
      userIds: [...hub.online()].filter((id) => coworkers.has(id)),
    });
  });
  app.put("/api/conversations/:id/typing", async (c) => {
    rateLimit(c, limiter, `typing:${c.get("user").id}`, 90, 60_000);
    const { typing } = await json(
      c,
      z.object({ typing: z.boolean() }).strict(),
    );
    const conversationId = c.req.param("id");
    const userId = member(c, conversationId);
    // Nobody writes in an archived channel.
    if (store.getConversation(conversationId)?.archived_at)
      return fail(403, "This channel is archived");
    hub.emit(
      { type: "typing", conversationId, userId, typing },
      conversationId,
    );
    return c.json({ ok: true });
  });
}
