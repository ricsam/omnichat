import type { Hono } from "hono";
import { z } from "zod";
import {
  AccessToken,
  ParticipantInfo_State,
  RoomServiceClient,
} from "livekit-server-sdk";
import { chmodSync } from "node:fs";
import { indexMentions, publishMessage } from "./inbox";
import {
  conversationAnchor,
  inConversation,
  promoteThreadRoot,
  threadInfo,
} from "./threads";
import { makePreview } from "./previews";
import { type Config } from "./config";
import {
  type Store,
  type MessageRow,
  type ConversationRow,
  type AttachmentRow,
  id,
  nowIso,
  publicAttachment,
  publicUser,
} from "./store";
import {
  type AppContext,
  type AppEnv,
  fail,
  rateLimit,
  RateLimiter,
  readBoundedBody,
} from "./security";
import { idSchema, json, markdownSchema, nameSchema } from "./validation";
import { type RealtimeHub } from "./events";

// Bun's Unicode string property covers one full emoji, including ZWJ sequences,
// flags and skin tone modifiers. It excludes arbitrary text and multiple emoji.
const emojiSchema = z
  .string()
  .max(32)
  .regex(new RegExp("^\\p{RGI_Emoji}$", "v"));

export function registerConversations(
  app: Hono<AppEnv>,
  config: Config,
  store: Store,
  hub: RealtimeHub,
  limiter: RateLimiter,
) {
  function member(c: AppContext, conversationId: string): ConversationRow {
    const conversation = store.getConversation(conversationId);
    if (!conversation || !store.isMember(conversationId, c.get("user").id))
      return fail(404, "Conversation not found");
    const current = store.getUser(c.get("user").id);
    if (!current || current.disabled)
      return fail(401, "Authentication required");
    return conversation;
  }
  function emitRoot(id: string) {
    const root = store.getMessage(id);
    if (root)
      hub.emit(
        { type: "message.updated", message: store.message(root) },
        root.conversation_id,
      );
  }
  function validMembers(userIds: string[]) {
    for (const userId of userIds) {
      const user = store.getUser(userId);
      if (!user || user.disabled)
        return fail(400, "One or more members are unavailable");
    }
  }
  function addConversation(
    c: AppContext,
    kind: "channel" | "dm",
    name: string,
    description: string,
    privateConversation: boolean,
    userIds: string[],
    dmKey: string | null = null,
  ) {
    const conversationId = id();
    store.db.transaction(() => {
      store.db
        .query(
          "INSERT INTO conversations(id,kind,name,description,private,dm_key,created_at) VALUES(?,?,?,?,?,?,?)",
        )
        .run(
          conversationId,
          kind,
          name,
          description,
          Number(privateConversation),
          dmKey,
          nowIso(),
        );
      for (const userId of userIds)
        store.db
          .query("INSERT INTO members(conversation_id,user_id) VALUES(?,?)")
          .run(conversationId, userId);
    })();
    hub.emit(
      { type: "conversations.changed" },
      conversationId,
      !privateConversation,
    );
    return store.conversation(
      store.getConversation(conversationId)!,
      c.get("user").id,
    );
  }
  app.get("/api/users", (c) =>
    c.json({
      users: store
        .users()
        .filter((u) => !u.disabled)
        .map(publicUser),
    }),
  );
  app.get("/api/conversations", (c) =>
    c.json({ conversations: store.conversations(c.get("user").id) }),
  );
  app.post("/api/conversations", async (c) => {
    rateLimit(c, limiter, `conversation:${c.get("user").id}`, 20, 60_000);
    const input = await json(
      c,
      z
        .object({
          name: nameSchema,
          description: z.string().trim().max(1000).optional(),
          private: z.boolean().optional(),
          memberIds: z.array(idSchema).max(49).optional(),
        })
        .strict(),
    );
    const members = [
      ...new Set([c.get("user").id, ...(input.memberIds ?? [])]),
    ];
    validMembers(members);
    return c.json(
      {
        conversation: addConversation(
          c,
          "channel",
          input.name,
          input.description ?? "",
          input.private ?? false,
          members,
        ),
      },
      201,
    );
  });
  app.post("/api/dms", async (c) => {
    rateLimit(c, limiter, `conversation:${c.get("user").id}`, 20, 60_000);
    const input = await json(
      c,
      z.object({ userIds: z.array(idSchema).min(1).max(49) }).strict(),
    );
    const members = [...new Set([c.get("user").id, ...input.userIds])].sort();
    if (members.length < 2)
      return fail(400, "Choose at least one other person");
    validMembers(members);
    const key = members.join(",");
    const existing = store.db
      .query<ConversationRow, [string]>(
        "SELECT * FROM conversations WHERE dm_key=?",
      )
      .get(key);
    if (existing)
      return c.json({
        conversation: store.conversation(existing, c.get("user").id),
      });
    return c.json(
      { conversation: addConversation(c, "dm", "", "", true, members, key) },
      201,
    );
  });
  app.post("/api/conversations/:id/join", (c) => {
    const conversation = store.getConversation(c.req.param("id"));
    if (
      !conversation ||
      conversation.private ||
      conversation.kind !== "channel"
    )
      return fail(404, "Public channel not found");
    store.db
      .query(
        "INSERT OR IGNORE INTO members(conversation_id,user_id) VALUES(?,?)",
      )
      .run(conversation.id, c.get("user").id);
    hub.emit({ type: "conversations.changed" }, conversation.id, true);
    return c.json({
      conversation: store.conversation(conversation, c.get("user").id),
    });
  });
  app.get("/api/conversations/:id/messages", (c) => {
    const conversation = member(c, c.req.param("id"));
    const limitRaw = c.req.query("limit") ?? "50";
    if (!/^\d+$/.test(limitRaw)) return fail(400, "Invalid page limit");
    const limit = Number(limitRaw);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      return fail(400, "Page limit must be between 1 and 100");
    const { before, after, around } = c.req.query();
    const cursors = [before, after, around].filter(
      (value) => value !== undefined,
    );
    const target = cursors.length ? store.getMessage(cursors[0]!) : null;
    if (
      cursors.length &&
      (cursors.length > 1 || target?.conversation_id !== conversation.id)
    )
      return fail(400, "Invalid message cursor");
    // Thread-only replies aren't part of this history. A window around one
    // opens at its thread root instead; other cursors only mark a position.
    const cursor =
      around && target ? conversationAnchor(store, target) : target;
    // Fetch short bounded windows for search hits and first unread, rather than
    // downloading every newer page before navigating into a long conversation.
    const earlier = (seq: number, count: number) =>
      store.db
        .query<MessageRow, [string, number, number]>(
          `SELECT * FROM messages m WHERE conversation_id=? AND seq<? AND ${inConversation("m")}
           ORDER BY seq DESC LIMIT ?`,
        )
        .all(conversation.id, seq, count)
        .reverse();
    const later = (seq: number, count: number) =>
      store.db
        .query<MessageRow, [string, number, number]>(
          `SELECT * FROM messages m WHERE conversation_id=? AND seq>? AND ${inConversation("m")}
           ORDER BY seq LIMIT ?`,
        )
        .all(conversation.id, seq, count);
    let rows: MessageRow[];
    if (around && cursor) {
      const previous = earlier(cursor.seq, Math.floor(limit / 3));
      rows = [
        ...previous,
        cursor,
        ...later(cursor.seq, limit - previous.length - 1),
      ];
    } else
      rows =
        after && cursor
          ? later(cursor.seq, limit)
          : earlier(cursor?.seq ?? Number.MAX_SAFE_INTEGER, limit);
    return c.json({
      messages: rows.map((m) => store.message(m)),
      hasMore: rows.length > 0 && earlier(rows[0].seq, 1).length > 0,
      hasNewer:
        rows.length > 0 && later(rows[rows.length - 1].seq, 1).length > 0,
    });
  });
  app.post("/api/conversations/:id/messages", async (c) => {
    const conversation = member(c, c.req.param("id"));
    rateLimit(c, limiter, `messages:${c.get("user").id}`, 60, 60_000);
    const input = await json(
      c,
      z
        .object({
          markdown: markdownSchema,
          attachmentIds: z.array(idSchema).max(10).optional(),
          replyToId: idSchema.optional(),
          // Keep a reply in its thread, out of the conversation history.
          threadOnly: z.boolean().optional(),
          giphyId: z
            .string()
            .regex(/^[A-Za-z0-9]{1,64}$/)
            .optional(),
        })
        .strict(),
    );
    if (input.giphyId && !config.giphyApiKey)
      return fail(400, "GIPHY is not configured");
    if (input.threadOnly && !input.replyToId)
      return fail(400, "Only a reply can stay in its thread");
    if (
      !input.markdown.trim() &&
      !input.attachmentIds?.length &&
      !input.giphyId
    )
      return fail(400, "Message must contain text, a GIF or attachments");
    const attachmentIds = [...new Set(input.attachmentIds ?? [])];
    const messageId = id();
    store.db.transaction(() => {
      member(c, conversation.id);
      if (
        input.replyToId &&
        store.getMessage(input.replyToId)?.conversation_id !== conversation.id
      )
        return fail(400, "Original message is unavailable");
      for (const attachmentId of attachmentIds) {
        const attachment = store.getAttachment(attachmentId);
        if (
          !attachment ||
          attachment.conversation_id !== conversation.id ||
          attachment.uploader_id !== c.get("user").id ||
          attachment.message_id
        )
          return fail(400, "Attachment is unavailable");
      }
      store.db
        .query(
          "INSERT INTO messages(id,conversation_id,author_id,markdown,created_at,giphy_id) VALUES(?,?,?,?,?,?)",
        )
        .run(
          messageId,
          conversation.id,
          c.get("user").id,
          input.markdown,
          nowIso(),
          input.giphyId ?? null,
        );
      indexMentions(store, conversation.id, messageId, input.markdown);
      if (input.replyToId)
        store.db
          .query(
            "INSERT INTO message_replies(message_id,parent_id,thread_only) VALUES(?,?,?)",
          )
          .run(messageId, input.replyToId, Number(input.threadOnly ?? false));
      for (const attachmentId of attachmentIds)
        store.db
          .query("UPDATE attachments SET message_id=? WHERE id=?")
          .run(messageId, attachmentId);
    })();
    const message = store.message(store.getMessage(messageId)!);
    publishMessage(store, hub, message);
    if (message.threadRootId) emitRoot(message.threadRootId);
    return c.json({ message }, 201);
  });
  app.on(["PUT", "DELETE"], "/api/messages/:id/reactions", async (c) => {
    const userId = c.get("user").id;
    rateLimit(c, limiter, `reactions:${userId}`, 120, 60_000);
    const { emoji } = await json(c, z.object({ emoji: emojiSchema }).strict());
    const message = store.getMessage(c.req.param("id"));
    if (!message) return fail(404, "Message not found");
    member(c, message.conversation_id);
    const add = c.req.method === "PUT";
    if (add) {
      const existing = store.db
        .query<{ emoji: string }, [string, string]>(
          "SELECT emoji FROM reactions WHERE message_id=? AND user_id=?",
        )
        .all(message.id, userId);
      if (existing.length >= 20 && !existing.some((row) => row.emoji === emoji))
        return fail(400, "You can add up to 20 reactions per message");
    }
    const { changes } = store.db
      .query(
        add
          ? "INSERT OR IGNORE INTO reactions(message_id,emoji,user_id) VALUES(?,?,?)"
          : "DELETE FROM reactions WHERE message_id=? AND emoji=? AND user_id=?",
      )
      .run(message.id, emoji, userId);
    const reactions = store.reactions(message.id);
    if (changes)
      hub.emit(
        {
          type: "message.reactions",
          conversationId: message.conversation_id,
          messageId: message.id,
          reactions,
        },
        message.conversation_id,
      );
    return c.json({ reactions });
  });
  app.patch("/api/messages/:id", async (c) => {
    const input = await json(
      c,
      z.object({ markdown: markdownSchema }).strict(),
    );
    const message = store.getMessage(c.req.param("id"));
    if (!message) return fail(404, "Message not found");
    member(c, message.conversation_id);
    if (message.author_id !== c.get("user").id)
      return fail(403, "Only the author may edit this message");
    if (store.isHuddle(message.id))
      return fail(403, "Huddle notices cannot be edited");
    if (
      !input.markdown.trim() &&
      !message.giphy_id &&
      !store.message(message).attachments.length
    )
      return fail(400, "Message must contain text, a GIF or attachments");
    store.db.transaction(() => {
      indexMentions(store, message.conversation_id, message.id, input.markdown);
      store.db
        .query("UPDATE messages SET markdown=?,edited_at=? WHERE id=?")
        .run(input.markdown, nowIso(), message.id);
    })();
    const updated = store.message(store.getMessage(message.id)!);
    hub.emit(
      { type: "message.updated", message: updated },
      message.conversation_id,
    );
    return c.json({ message: updated });
  });
  app.delete("/api/messages/:id", (c) => {
    const message = store.getMessage(c.req.param("id"));
    if (!message) return fail(404, "Message not found");
    member(c, message.conversation_id);
    if (
      message.author_id !== c.get("user").id &&
      c.get("user").role !== "admin"
    )
      return fail(
        403,
        "Only the author or an administrator may delete this message",
      );
    const attachments = store.db
      .query<AttachmentRow, [string]>(
        "SELECT * FROM attachments WHERE message_id=?",
      )
      .all(message.id);
    const { threadRootId } = threadInfo(store, message.id);
    const newRootId = store.db.transaction(() => {
      const promoted = promoteThreadRoot(store, message.id);
      store.db
        .query("DELETE FROM attachments WHERE message_id=?")
        .run(message.id);
      store.db.query("DELETE FROM messages WHERE id=?").run(message.id);
      return promoted;
    })();
    for (const attachment of attachments)
      store.removeFiles(attachment.id, attachment.preview_width !== null);
    hub.emit(
      {
        type: "message.deleted",
        conversationId: message.conversation_id,
        messageId: message.id,
        newRootId,
      },
      message.conversation_id,
    );
    const rootId = newRootId ?? threadRootId;
    if (rootId) emitRoot(rootId);
    return c.json({ ok: true });
  });
  app.post("/api/conversations/:id/uploads", async (c) => {
    const conversation = member(c, c.req.param("id"));
    rateLimit(c, limiter, `uploads:${c.get("user").id}`, 20, 60_000);
    const pending = store.db
      .query<{ n: number }, [string]>(
        "SELECT COUNT(*) AS n FROM attachments WHERE uploader_id=? AND message_id IS NULL",
      )
      .get(c.get("user").id)!.n;
    if (pending >= 50) return fail(429, "Too many unattached uploads");
    const contentType = c.req.header("content-type") ?? "";
    if (!contentType.toLowerCase().startsWith("multipart/form-data;"))
      return fail(415, "Upload must use multipart/form-data");
    const bytes = await readBoundedBody(
      c.req.raw,
      config.maxUploadBytes + 64 * 1024,
    );
    let form: FormData;
    try {
      form = await new Response(new Uint8Array(bytes), {
        headers: { "Content-Type": contentType },
      }).formData();
    } catch {
      return fail(400, "Invalid multipart upload");
    }
    const files = form.getAll("file");
    if (
      files.length !== 1 ||
      !(files[0] instanceof File) ||
      [...form.keys()].some((key) => key !== "file")
    )
      return fail(400, "Provide one file");
    const file = files[0];
    if (file.size > config.maxUploadBytes)
      return fail(413, "File exceeds upload size limit");
    const attachmentId = id();
    // User filenames never participate in filesystem paths; scrub controls and separators in display names.
    const name = (
      file.name.replace(/[\x00-\x1f\x7f/\\]/g, "_").trim() || "attachment"
    ).slice(0, 255);
    const mime = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(file.type)
      ? file.type
      : "application/octet-stream";
    const preview = await makePreview(file);
    const path = store.filePath(attachmentId, "original");
    try {
      await Bun.write(path, file);
      chmodSync(path, 0o600);
      if (preview) {
        const previewPath = store.filePath(attachmentId, "preview");
        await Bun.write(previewPath, preview.blob);
        chmodSync(previewPath, 0o600);
      }
      member(c, conversation.id);
      const currentPending = store.db
        .query<{ n: number }, [string]>(
          "SELECT COUNT(*) AS n FROM attachments WHERE uploader_id=? AND message_id IS NULL",
        )
        .get(c.get("user").id)!.n;
      if (currentPending >= 50) return fail(429, "Too many unattached uploads");
      store.db
        .query(
          "INSERT INTO attachments(id,conversation_id,uploader_id,name,size,type,created_at,preview_width,preview_height) VALUES(?,?,?,?,?,?,?,?,?)",
        )
        .run(
          attachmentId,
          conversation.id,
          c.get("user").id,
          name,
          file.size,
          mime,
          nowIso(),
          preview?.width ?? null,
          preview?.height ?? null,
        );
    } catch (error) {
      store.removeFiles(attachmentId, Boolean(preview));
      throw error;
    }
    return c.json(
      { attachment: publicAttachment(store.getAttachment(attachmentId)!) },
      201,
    );
  });
  async function openFile(
    c: AppContext,
    attachmentId: string,
    variant: "original" | "preview",
  ) {
    if (!idSchema.safeParse(attachmentId).success)
      return fail(404, "File not found");
    const attachment = store.getAttachment(attachmentId);
    if (!attachment) return fail(404, "File not found");
    member(c, attachment.conversation_id);
    if (!attachment.message_id && attachment.uploader_id !== c.get("user").id)
      return fail(404, "File not found");
    if (
      variant === "preview" &&
      !(attachment.preview_width && attachment.preview_height)
    )
      return fail(404, "File not found");
    const file = Bun.file(store.filePath(attachment.id, variant));
    if (!(await file.exists())) return fail(404, "File not found");
    return { attachment, file };
  }
  const fileHeaders = {
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cache-Control": "private, no-store",
  };
  app.get("/api/files/:id/preview", async (c) => {
    const { file } = await openFile(c, c.req.param("id"), "preview");
    return new Response(file, {
      headers: {
        ...fileHeaders,
        "Content-Type": "image/webp",
        "Content-Disposition": "inline",
      },
    });
  });
  app.get("/api/files/:id", async (c) => {
    const { attachment, file } = await openFile(
      c,
      c.req.param("id"),
      "original",
    );
    const asciiName = attachment.name.replace(/[^\x20-\x7e]|["\\]/g, "_");
    const encoded = encodeURIComponent(attachment.name).replace(
      /['()*]/g,
      (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    return new Response(file, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${asciiName}"; filename*=UTF-8''${encoded}`,
        ...fileHeaders,
      },
    });
  });
  app.post("/api/conversations/:id/call", async (c) => {
    const conversation = member(c, c.req.param("id"));
    if (!config.livekit) return fail(503, "Calls are not configured");
    rateLimit(c, limiter, `calls:${c.get("user").id}`, 20, 60_000);
    const room = `omnichat-${conversation.id}`;
    const token = new AccessToken(
      config.livekit.apiKey,
      config.livekit.apiSecret,
      { identity: c.get("user").id, name: c.get("user").name, ttl: 300 },
    );
    token.addGrant({
      roomJoin: true,
      room,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
      canUpdateOwnMetadata: false,
    });
    const jwt = await token.toJwt();
    member(c, conversation.id);
    return c.json({ token: jwt, url: config.livekit.url, room });
  });

  // Issuing a token does not mean someone joined. Only announce a room after
  // LiveKit confirms a participant, and use its instance SID (not the stable
  // conversation room name) to deduplicate concurrent joins and reconnects.
  app.post("/api/conversations/:id/call/connected", async (c) => {
    const conversation = member(c, c.req.param("id"));
    const livekit = config.livekit;
    if (!livekit) return fail(503, "Calls are not configured");
    rateLimit(c, limiter, `connected:${c.get("user").id}`, 60, 60_000);
    const roomName = `omnichat-${conversation.id}`;
    const client = new RoomServiceClient(
      livekit.internalUrl || livekit.url.replace(/^ws/, "http"),
      livekit.apiKey,
      livekit.apiSecret,
      { requestTimeout: 4 },
    );
    const [rooms, participants] = await Promise.all([
      client.listRooms([roomName]),
      client.listParticipants(roomName),
    ]).catch(() => fail(503, "Unable to verify the huddle with LiveKit"));
    member(c, conversation.id);
    const room = rooms.find((r) => r.name === roomName);
    const active = participants.filter(
      (p) => p.state === ParticipantInfo_State.ACTIVE,
    );
    if (!room?.sid || !active.some((p) => p.identity === c.get("user").id))
      return fail(409, "Huddle is not connected yet");
    const starter = active
      .sort((a, b) => Number(a.joinedAtMs - b.joinedAtMs))
      .find(
        (p) =>
          store.isMember(conversation.id, p.identity) &&
          !store.getUser(p.identity)?.disabled,
      )!;
    const messageId = store.db.transaction(() => {
      if (
        store.db
          .query("SELECT 1 FROM huddle_starts WHERE room_sid=?")
          .get(room.sid)
      )
        return;
      const messageId = id();
      store.db
        .query(
          "INSERT INTO messages(id,conversation_id,author_id,markdown,created_at) VALUES(?,?,?,'Started a huddle',?)",
        )
        .run(messageId, conversation.id, starter.identity, nowIso());
      store.db
        .query("INSERT INTO huddle_starts(room_sid,message_id) VALUES(?,?)")
        .run(room.sid, messageId);
      return messageId;
    })();
    if (messageId) {
      const message = store.message(store.getMessage(messageId)!);
      publishMessage(store, hub, message);
    }
    return c.json({ ok: true });
  });
}
