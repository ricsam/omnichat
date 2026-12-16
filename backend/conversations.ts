import type { Hono } from "hono";
import { z } from "zod";
import { chmodSync } from "node:fs";
import {
  canCreateChannel,
  isWorkspaceAdmin,
  type Actor,
} from "../shared/permissions";
import {
  DESCRIPTION_MAX,
  TOPIC_MAX,
  channelNameProblem,
  normalizeChannelName,
} from "../shared/channels";
import type { User, WorkspaceRole } from "../shared/types";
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
  type WorkspaceRow,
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
import { idSchema, json, markdownSchema } from "./validation";
import { type RealtimeHub } from "./events";
import { actorFor, channelAccess, writable } from "./access";
import { defaultWorkspace, dmKey, visibleTo } from "./workspaces";
import { channelNameTaken } from "./channels";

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
  /** A workspace the person belongs to: the one named, or their first. */
  function workspaceFor(c: AppContext, workspaceId: string | undefined) {
    const user = c.get("user");
    const workspace = workspaceId
      ? store.getWorkspace(workspaceId)
      : defaultWorkspace(store, user.id);
    if (!workspace || !store.workspaceMember(workspace.id, user.id))
      return fail(404, "Workspace not found");
    return { workspace, actor: actorFor(store, user, workspace) };
  }
  /** Active accounts in the workspace; guests only when an owner or admin adds them. */
  function validMembers(
    workspace: WorkspaceRow,
    actor: Actor,
    userIds: string[],
  ) {
    for (const userId of userIds) {
      const user = store.getUser(userId);
      const membership = store.workspaceMember(workspace.id, userId);
      if (!user || user.disabled || !membership)
        return fail(400, "One or more members are unavailable");
      if (
        membership.role === "guest" &&
        userId !== actor.id &&
        !isWorkspaceAdmin(actor)
      )
        return fail(403, "Only owners and admins can add guests to channels");
    }
  }
  function addConversation(
    c: AppContext,
    workspace: WorkspaceRow,
    kind: "channel" | "dm",
    fields: {
      name: string;
      topic: string;
      description: string;
      private: boolean;
    },
    userIds: string[],
    key: string | null = null,
  ) {
    const conversationId = id();
    const creator = c.get("user").id;
    store.db.transaction(() => {
      if (
        kind === "channel" &&
        channelNameTaken(store, workspace.id, fields.name)
      )
        return fail(409, "A channel with this name already exists");
      store.db
        .query(
          `INSERT INTO conversations(id,kind,name,description,private,dm_key,created_at,workspace_id,topic,created_by)
           VALUES(?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          conversationId,
          kind,
          fields.name,
          fields.description,
          Number(fields.private),
          key,
          nowIso(),
          workspace.id,
          fields.topic,
          kind === "channel" ? creator : null,
        );
      // The creator manages the channel they made.
      for (const userId of userIds)
        store.db
          .query(
            "INSERT INTO members(conversation_id,user_id,role) VALUES(?,?,?)",
          )
          .run(
            conversationId,
            userId,
            kind === "channel" && userId === creator ? "manager" : "member",
          );
    })();
    if (kind === "channel" && !fields.private)
      hub.emitToWorkspace(workspace.id, { type: "conversations.changed" });
    else hub.emitToUsers(userIds, { type: "conversations.changed" });
    return store.conversation(store.getConversation(conversationId)!, creator);
  }
  // Everyone in the person's workspaces (in one with workspaceId), with
  // their role in each; guests see only the people in their conversations.
  app.get("/api/users", (c) => {
    const viewer = c.get("user");
    const workspaceId = c.req.query("workspaceId");
    const memberships = store
      .workspaceMemberships(viewer.id)
      .filter(
        (m) => workspaceId === undefined || m.workspace_id === workspaceId,
      );
    if (workspaceId !== undefined && !memberships.length)
      return fail(404, "Workspace not found");
    const roles = new Map<string, Record<string, WorkspaceRole>>();
    for (const membership of memberships) {
      const rows = store.db
        .query<{ user_id: string; role: WorkspaceRole }, [string]>(
          "SELECT user_id, role FROM workspace_members WHERE workspace_id=?",
        )
        .all(membership.workspace_id);
      const visible = new Set(
        visibleTo(
          store,
          membership.workspace_id,
          viewer.id,
          membership.role,
          rows.map((row) => row.user_id),
        ),
      );
      for (const row of rows)
        if (visible.has(row.user_id))
          roles.set(row.user_id, {
            ...roles.get(row.user_id),
            [membership.workspace_id]: row.role,
          });
    }
    const users: User[] = store
      .users()
      .filter((u) => !u.disabled && roles.has(u.id))
      .map((u) => ({ ...publicUser(u), workspaces: roles.get(u.id) }));
    return c.json({ users });
  });
  app.get("/api/conversations", (c) => {
    const userId = c.get("user").id;
    const workspaceId = c.req.query("workspaceId");
    if (
      workspaceId !== undefined &&
      !store.workspaceMember(workspaceId, userId)
    )
      return fail(404, "Workspace not found");
    return c.json({ conversations: store.conversations(userId, workspaceId) });
  });
  app.get("/api/conversations/:id", (c) => {
    const conversation = store.getConversation(c.req.param("id"));
    if (
      !conversation ||
      !channelAccess(store, c.get("user"), conversation).can.visible
    )
      return fail(404, "Conversation not found");
    return c.json({
      conversation: store.conversation(conversation, c.get("user").id),
    });
  });
  app.post("/api/conversations", async (c) => {
    rateLimit(c, limiter, `conversation:${c.get("user").id}`, 20, 60_000);
    const input = await json(
      c,
      z
        .object({
          workspaceId: idSchema.optional(),
          name: z.string().trim().max(400),
          topic: z.string().trim().max(TOPIC_MAX).optional(),
          description: z.string().trim().max(DESCRIPTION_MAX).optional(),
          private: z.boolean().optional(),
          memberIds: z.array(idSchema).max(49).optional(),
        })
        .strict(),
    );
    const name = normalizeChannelName(input.name);
    const problem = channelNameProblem(name);
    if (problem) return fail(400, problem);
    const { workspace, actor } = workspaceFor(c, input.workspaceId);
    if (
      !canCreateChannel(actor, { channelCreation: workspace.channel_creation })
    )
      return fail(
        403,
        "You don't have permission to create channels in this workspace",
      );
    const members = [...new Set([actor.id, ...(input.memberIds ?? [])])];
    validMembers(workspace, actor, members);
    return c.json(
      {
        conversation: addConversation(
          c,
          workspace,
          "channel",
          {
            name,
            topic: input.topic ?? "",
            description: input.description ?? "",
            private: input.private ?? false,
          },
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
      z
        .object({
          workspaceId: idSchema.optional(),
          userIds: z.array(idSchema).min(1).max(50),
        })
        .strict(),
    );
    const userId = c.get("user").id;
    // Just yourself is a DM too: a private place for notes.
    const members = [...new Set([userId, ...input.userIds])].sort();
    if (members.length > 50)
      return fail(400, "Direct messages support up to 50 members");
    // Without a workspace, the person's first one that everyone shares.
    const memberships = store.workspaceMemberships(userId);
    const membership = input.workspaceId
      ? memberships.find((m) => m.workspace_id === input.workspaceId)
      : memberships.find((m) =>
          members.every((id) => store.workspaceMember(m.workspace_id, id)),
        );
    if (input.workspaceId && !membership)
      return fail(404, "Workspace not found");
    const workspace = membership && store.getWorkspace(membership.workspace_id);
    if (!workspace) return fail(400, "One or more members are unavailable");
    const visible = new Set(
      visibleTo(store, workspace.id, userId, membership.role, members),
    );
    for (const memberId of members) {
      const user = store.getUser(memberId);
      if (
        !user ||
        user.disabled ||
        !store.workspaceMember(workspace.id, memberId) ||
        !visible.has(memberId)
      )
        return fail(400, "One or more members are unavailable");
    }
    const key = dmKey(workspace.id, members);
    const existing = store.db
      .query<ConversationRow, [string]>(
        "SELECT * FROM conversations WHERE dm_key=?",
      )
      .get(key);
    if (existing)
      return c.json({ conversation: store.conversation(existing, userId) });
    return c.json(
      {
        conversation: addConversation(
          c,
          workspace,
          "dm",
          { name: "", topic: "", description: "", private: true },
          members,
          key,
        ),
      },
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
    const user = c.get("user");
    const access = channelAccess(store, user, conversation);
    if (!access.member) {
      if (!access.can.join)
        return conversation.archived_at !== null && access.can.visible
          ? fail(403, "This channel is archived")
          : fail(404, "Public channel not found");
      store.db
        .query(
          "INSERT OR IGNORE INTO members(conversation_id,user_id) VALUES(?,?)",
        )
        .run(conversation.id, user.id);
      hub.emitToWorkspace(conversation.workspace_id, {
        type: "conversations.changed",
      });
    }
    return c.json({ conversation: store.conversation(conversation, user.id) });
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
    // Archived channels are read-only. Where posting is limited to channel
    // managers, everyone can still reply in threads.
    const allowed = () => {
      const current = member(c, conversation.id);
      writable(current);
      const { can } = channelAccess(store, c.get("user"), current);
      if (!(input.threadOnly ? can.reply : can.post))
        return fail(
          403,
          "Only channel managers, owners and admins can post in this channel",
        );
    };
    allowed();
    store.db.transaction(() => {
      allowed();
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
    writable(member(c, message.conversation_id));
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
    writable(member(c, message.conversation_id));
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
    const conversation = member(c, message.conversation_id);
    writable(conversation);
    // Owners and admins moderate the conversations they're in.
    if (
      message.author_id !== c.get("user").id &&
      !isWorkspaceAdmin(channelAccess(store, c.get("user"), conversation).actor)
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
    writable(conversation);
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
      writable(member(c, conversation.id));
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
}
