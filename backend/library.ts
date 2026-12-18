import type { Hono } from "hono";
import type { RealtimeHub } from "./events";
import {
  type AppContext,
  type AppEnv,
  fail,
  rateLimit,
  type RateLimiter,
} from "./security";
import type { MessageRow, Store } from "./store";

// External content keeps messages as the only source of text. Rebuild once in
// the migration, then maintain the index in the transaction of each write.
export const librarySchema = `
  CREATE VIRTUAL TABLE message_search USING fts5(
    markdown, content='messages', content_rowid='seq',
    tokenize='unicode61 remove_diacritics 2', prefix='1 2 3'
  );
  CREATE TRIGGER message_search_insert AFTER INSERT ON messages BEGIN
    INSERT INTO message_search(rowid,markdown) VALUES(new.seq,new.markdown);
  END;
  CREATE TRIGGER message_search_delete AFTER DELETE ON messages BEGIN
    INSERT INTO message_search(message_search,rowid,markdown) VALUES('delete',old.seq,old.markdown);
  END;
  CREATE TRIGGER message_search_update AFTER UPDATE OF markdown,seq ON messages BEGIN
    INSERT INTO message_search(message_search,rowid,markdown) VALUES('delete',old.seq,old.markdown);
    INSERT INTO message_search(rowid,markdown) VALUES(new.seq,new.markdown);
  END;
  INSERT INTO message_search(message_search) VALUES('rebuild');

  CREATE TABLE message_pins (
    message_seq INTEGER PRIMARY KEY REFERENCES messages(seq) ON DELETE CASCADE
  );
  CREATE TABLE message_saves (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    message_seq INTEGER NOT NULL REFERENCES messages(seq) ON DELETE CASCADE,
    PRIMARY KEY(user_id,message_seq)
  );
  CREATE INDEX saves_message ON message_saves(message_seq);
`;

export function isPinned(store: Store, messageId: string): boolean {
  return Boolean(
    store.db
      .query(
        "SELECT 1 FROM message_pins WHERE message_seq=(SELECT seq FROM messages WHERE id=?)",
      )
      .get(messageId),
  );
}

// Binding a MATCH parameter prevents SQL injection but still passes it to the
// FTS parser. Only emit quoted literal word prefixes, not caller-supplied syntax.
function searchExpression(query: string | undefined) {
  if (!query || query.length > 200)
    return fail(400, "Enter a search of up to 200 characters");
  const terms = query.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu);
  if (!terms || terms.length > 16)
    return fail(400, "Enter between 1 and 16 search words");
  return terms.map((word) => `"${word}"*`).join(" AND ");
}

// Recheck membership for both the private list and the IDs used by the UI. A
// membership only counts while the person is in the conversation's workspace.
const savedMessages = `FROM message_saves s
  JOIN messages m ON m.seq=s.message_seq
  JOIN members ON members.conversation_id=m.conversation_id AND members.user_id=s.user_id
  JOIN conversations c ON c.id=m.conversation_id
  JOIN workspace_members w ON w.workspace_id=c.workspace_id AND w.user_id=s.user_id
  WHERE s.user_id=?`;

export function registerLibrary(
  app: Hono<AppEnv>,
  store: Store,
  hub: RealtimeHub,
  limiter: RateLimiter,
) {
  function page(c: AppContext, conversationId?: string) {
    const userId = c.get("user").id;
    if (conversationId !== undefined && !store.isMember(conversationId, userId))
      return fail(404, "Conversation not found");
    const workspaceId = c.req.query("workspaceId") ?? null;
    if (workspaceId !== null && !store.workspaceMember(workspaceId, userId))
      return fail(404, "Workspace not found");
    const raw = c.req.query("limit") ?? "25";
    const limit = Number(raw);
    if (!/^\d+$/.test(raw) || limit < 1 || limit > 100)
      return fail(400, "Page limit must be between 1 and 100");
    let before = Number.MAX_SAFE_INTEGER;
    const cursor = c.req.query("before");
    if (cursor !== undefined) {
      const message = store.getMessage(cursor);
      if (
        !message ||
        (conversationId !== undefined &&
          message.conversation_id !== conversationId) ||
        !store.isMember(message.conversation_id, userId)
      )
        return fail(400, "Invalid message cursor");
      before = message.seq;
    }
    return { userId, before, limit, workspaceId };
  }
  function results(rows: MessageRow[], limit: number) {
    return {
      messages: rows.slice(0, limit).map((row) => store.message(row)),
      hasMore: rows.length > limit,
    };
  }

  app.get("/api/search", (c) => {
    rateLimit(c, limiter, `search:${c.get("user").id}`, 120, 60_000);
    const match = searchExpression(c.req.query("q"));
    const scope = c.req.query("conversationId");
    const { userId, before, limit, workspaceId } = page(c, scope);
    const rows = store.db
      .query<
        MessageRow,
        [
          string,
          string,
          number,
          string | null,
          string | null,
          string | null,
          string | null,
          number,
        ]
      >(
        `SELECT m.* FROM message_search
         JOIN messages m ON m.seq=message_search.rowid
         JOIN members ON members.conversation_id=m.conversation_id AND members.user_id=?
         JOIN conversations c ON c.id=m.conversation_id
         JOIN workspace_members w ON w.workspace_id=c.workspace_id AND w.user_id=members.user_id
         WHERE message_search MATCH ? AND message_search.rowid<?
           AND (? IS NULL OR m.conversation_id=?)
           AND (? IS NULL OR c.workspace_id=?)
         ORDER BY message_search.rowid DESC LIMIT ?`,
      )
      .all(
        userId,
        match,
        before,
        scope ?? null,
        scope ?? null,
        workspaceId,
        workspaceId,
        limit + 1,
      );
    return c.json(results(rows, limit));
  });

  app.get("/api/saved", (c) => {
    const { userId, before, limit, workspaceId } = page(c);
    const rows = store.db
      .query<
        MessageRow,
        [string, number, string | null, string | null, number]
      >(
        `SELECT m.* ${savedMessages} AND s.message_seq<?
           AND (? IS NULL OR c.workspace_id=?)
         ORDER BY s.message_seq DESC LIMIT ?`,
      )
      .all(userId, before, workspaceId, workspaceId, limit + 1);
    return c.json(results(rows, limit));
  });
  app.get("/api/saved/ids", (c) => {
    const ids = store.db
      .query<{ id: string }, [string]>(
        `SELECT m.id ${savedMessages} ORDER BY s.message_seq DESC`,
      )
      .all(c.get("user").id)
      .map((row) => row.id);
    return c.json({ ids });
  });
  app.get("/api/conversations/:id/pins", (c) => {
    const id = c.req.param("id");
    const { before, limit } = page(c, id);
    const rows = store.db
      .query<MessageRow, [string, number, number]>(
        `SELECT m.* FROM message_pins p JOIN messages m ON m.seq=p.message_seq
         WHERE m.conversation_id=? AND p.message_seq<? ORDER BY p.message_seq DESC LIMIT ?`,
      )
      .all(id, before, limit + 1);
    return c.json(results(rows, limit));
  });

  function target(c: AppContext, id: string) {
    const userId = c.get("user").id;
    rateLimit(c, limiter, `library:${userId}`, 120, 60_000);
    const message = store.getMessage(id);
    if (!message || !store.isMember(message.conversation_id, userId))
      return fail(404, "Message not found");
    return message;
  }
  app.on(["PUT", "DELETE"], "/api/messages/:id/save", (c) => {
    const message = target(c, c.req.param("id"));
    const userId = c.get("user").id;
    const { changes } = store.db
      .query(
        c.req.method === "PUT"
          ? "INSERT OR IGNORE INTO message_saves(user_id,message_seq) VALUES(?,?)"
          : "DELETE FROM message_saves WHERE user_id=? AND message_seq=?",
      )
      .run(userId, message.seq);
    if (changes) hub.emitTo(userId, { type: "saved.changed" });
    return c.json({ ok: true });
  });
  app.on(["PUT", "DELETE"], "/api/messages/:id/pin", (c) => {
    const message = target(c, c.req.param("id"));
    // Pins are shared: an archived channel's stay as they are.
    if (store.getConversation(message.conversation_id)?.archived_at)
      return fail(403, "This channel is archived");
    const { changes } = store.db
      .query(
        c.req.method === "PUT"
          ? "INSERT OR IGNORE INTO message_pins(message_seq) VALUES(?)"
          : "DELETE FROM message_pins WHERE message_seq=?",
      )
      .run(message.seq);
    if (changes)
      hub.emit(
        { type: "message.updated", message: store.message(message) },
        message.conversation_id,
      );
    return c.json({ ok: true });
  });
}
