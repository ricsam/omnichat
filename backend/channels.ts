// Slack-style channel management: settings, archiving, deletion, members and
// channel managers. Who may do what is channelAbilities in
// shared/permissions.ts; every handler checks it again inside its write
// transaction.
import type { Hono } from "hono";
import { z } from "zod";
import {
  DESCRIPTION_MAX,
  TOPIC_MAX,
  channelNameProblem,
  normalizeChannelName,
} from "../shared/channels";
import { channelAccess } from "./access";
import type { RealtimeHub } from "./events";
import {
  type AppContext,
  type AppEnv,
  fail,
  rateLimit,
  type RateLimiter,
} from "./security";
import { type ConversationRow, type Store, nowIso } from "./store";
import { idSchema, json } from "./validation";

/**
 * Channel names are unique in their workspace, archived channels included.
 * Names from before the naming rules count as what they'd become today, so
 * "General Chat" keeps "general-chat" from being created next to it.
 */
export function channelNameTaken(
  store: Store,
  workspaceId: string,
  name: string,
  exceptId = "",
) {
  const wanted = normalizeChannelName(name);
  return store.db
    .query<{ id: string; name: string }, [string]>(
      "SELECT id, name FROM conversations WHERE workspace_id=? AND kind='channel'",
    )
    .all(workspaceId)
    .some(
      (channel) =>
        channel.id !== exceptId &&
        normalizeChannelName(channel.name) === wanted,
    );
}

export function registerChannels(
  app: Hono<AppEnv>,
  store: Store,
  hub: RealtimeHub,
  limiter: RateLimiter,
) {
  const manage = (c: AppContext) =>
    rateLimit(c, limiter, `manage:${c.get("user").id}`, 120, 60_000);
  function channel(c: AppContext, conversationId: string) {
    const conversation = store.getConversation(conversationId);
    if (!conversation) return fail(404, "Conversation not found");
    const access = channelAccess(store, c.get("user"), conversation);
    if (!access.can.visible) return fail(404, "Conversation not found");
    if (conversation.kind !== "channel")
      return fail(400, "Direct messages have no channel settings");
    return { conversation, ...access };
  }
  // Everyone in the workspace sees a public channel's details, only its
  // members a private one's. People added or removed hear about it too.
  function changed(before: ConversationRow, extra: string[] = []) {
    const after = store.getConversation(before.id);
    const everyone = !before.private || (after !== null && !after.private);
    hub.emitToUsers(
      [
        ...(everyone
          ? store.workspaceMemberIds(before.workspace_id)
          : store.memberIds(before.id)),
        ...extra,
      ],
      { type: "conversations.changed" },
    );
  }
  const view = (c: AppContext, conversationId: string) => ({
    conversation: store.conversation(
      store.getConversation(conversationId)!,
      c.get("user").id,
    ),
  });

  app.patch("/api/conversations/:id", async (c) => {
    manage(c);
    const input = await json(
      c,
      z
        .object({
          name: z.string().trim().max(400).optional(),
          topic: z.string().trim().max(TOPIC_MAX).optional(),
          description: z.string().trim().max(DESCRIPTION_MAX).optional(),
          private: z.boolean().optional(),
          posting: z.enum(["everyone", "managers"]).optional(),
          defaultChannel: z.boolean().optional(),
        })
        .strict()
        .refine((v) => Object.keys(v).length > 0),
    );
    const name =
      input.name === undefined ? undefined : normalizeChannelName(input.name);
    const before = channel(c, c.req.param("id")).conversation;
    store.db.transaction(() => {
      const { conversation, can } = channel(c, before.id);
      if (conversation.archived_at !== null)
        return fail(403, "This channel is archived");
      const rename = name !== undefined && name !== conversation.name;
      const details =
        (input.topic !== undefined && input.topic !== conversation.topic) ||
        (input.description !== undefined &&
          input.description !== conversation.description);
      const privacy =
        input.private !== undefined &&
        input.private !== Boolean(conversation.private);
      const posting =
        input.posting !== undefined && input.posting !== conversation.posting;
      const defaults =
        input.defaultChannel !== undefined &&
        input.defaultChannel !== Boolean(conversation.default_channel);
      if (
        (rename && !can.rename) ||
        (details && !can.editDetails) ||
        (privacy && !(input.private ? can.makePrivate : can.makePublic)) ||
        (posting && !can.setPosting) ||
        (defaults && !can.setDefault)
      )
        return fail(403, "You don't have permission to change this channel");
      const isPrivate = input.private ?? Boolean(conversation.private);
      if (input.defaultChannel && isPrivate)
        return fail(400, "Only public channels can be default channels");
      if (rename) {
        const problem = channelNameProblem(name!);
        if (problem) return fail(400, problem);
        if (
          channelNameTaken(
            store,
            conversation.workspace_id,
            name!,
            conversation.id,
          )
        )
          return fail(409, "A channel with this name already exists");
      }
      store.db
        .query(
          `UPDATE conversations SET name=?,topic=?,description=?,private=?,posting=?,default_channel=?
           WHERE id=?`,
        )
        .run(
          name ?? conversation.name,
          input.topic ?? conversation.topic,
          input.description ?? conversation.description,
          Number(isPrivate),
          input.posting ?? conversation.posting,
          // Private channels can't be default channels.
          isPrivate
            ? 0
            : Number(
                input.defaultChannel ?? Boolean(conversation.default_channel),
              ),
          conversation.id,
        );
    })();
    changed(before);
    return c.json(view(c, before.id));
  });

  for (const archive of [true, false])
    app.post(
      `/api/conversations/:id/${archive ? "archive" : "unarchive"}`,
      (c) => {
        manage(c);
        const before = channel(c, c.req.param("id")).conversation;
        store.db.transaction(() => {
          const { conversation, can } = channel(c, before.id);
          if ((conversation.archived_at !== null) === archive)
            return fail(
              409,
              archive
                ? "This channel is already archived"
                : "This channel isn't archived",
            );
          if (!(archive ? can.archive : can.unarchive))
            return fail(
              403,
              `You don't have permission to ${archive ? "archive" : "unarchive"} this channel`,
            );
          // Archived channels can't be default channels.
          if (archive)
            store.db
              .query(
                "UPDATE conversations SET archived_at=?, default_channel=0 WHERE id=?",
              )
              .run(nowIso(), conversation.id);
          else
            store.db
              .query("UPDATE conversations SET archived_at=NULL WHERE id=?")
              .run(conversation.id);
        })();
        changed(before);
        return c.json(view(c, before.id));
      },
    );

  app.delete("/api/conversations/:id", (c) => {
    manage(c);
    const { conversation, can } = channel(c, c.req.param("id"));
    if (!can.delete)
      return fail(403, "Only owners and admins can delete channels");
    const recipients = conversation.private
      ? store.memberIds(conversation.id)
      : store.workspaceMemberIds(conversation.workspace_id);
    const uploads = store.db.transaction(() =>
      store.deleteConversationRows(conversation.id),
    )();
    store.removeUploads(uploads);
    hub.emitToUsers(recipients, { type: "conversations.changed" });
    return c.json({ ok: true });
  });

  app.post("/api/conversations/:id/members", async (c) => {
    manage(c);
    const { userIds } = await json(
      c,
      z.object({ userIds: z.array(idSchema).min(1).max(100) }).strict(),
    );
    const before = channel(c, c.req.param("id")).conversation;
    const added = store.db.transaction(() => {
      const { conversation, can } = channel(c, before.id);
      if (!can.addMembers)
        return fail(403, "You can't add people to this channel");
      const fresh: string[] = [];
      for (const userId of new Set(userIds)) {
        const account = store.getUser(userId);
        const membership = store.workspaceMember(
          conversation.workspace_id,
          userId,
        );
        if (!account || account.disabled || !membership)
          return fail(400, "One or more people are unavailable");
        if (membership.role === "guest" && !can.addGuests)
          return fail(403, "Only owners and admins can add guests to channels");
        const { changes } = store.db
          .query(
            "INSERT OR IGNORE INTO members(conversation_id,user_id) VALUES(?,?)",
          )
          .run(conversation.id, userId);
        if (changes) fresh.push(userId);
      }
      return fresh;
    })();
    changed(before, added);
    return c.json(view(c, before.id));
  });

  app.patch("/api/conversations/:id/members/:userId", async (c) => {
    manage(c);
    const { role } = await json(
      c,
      z.object({ role: z.enum(["manager", "member"]) }).strict(),
    );
    const userId = c.req.param("userId");
    const before = channel(c, c.req.param("id")).conversation;
    store.db.transaction(() => {
      const { conversation, can } = channel(c, before.id);
      if (!can.setManagers)
        return fail(403, "You can't change this channel's managers");
      if (!store.isMember(conversation.id, userId))
        return fail(404, "Member not found");
      if (
        role === "manager" &&
        store.workspaceMember(conversation.workspace_id, userId)?.role ===
          "guest"
      )
        return fail(400, "Guests can't be channel managers");
      store.db
        .query(
          "UPDATE members SET role=? WHERE conversation_id=? AND user_id=?",
        )
        .run(role, conversation.id, userId);
    })();
    changed(before);
    return c.json(view(c, before.id));
  });

  app.delete("/api/conversations/:id/members/:userId", (c) => {
    manage(c);
    const userId = c.req.param("userId");
    if (userId === c.get("user").id)
      return fail(400, "Leave the channel instead");
    const before = channel(c, c.req.param("id")).conversation;
    store.db.transaction(() => {
      const { conversation, can } = channel(c, before.id);
      if (!can.removeMembers)
        return fail(403, "You can't remove people from this channel");
      const { changes } = store.db
        .query("DELETE FROM members WHERE conversation_id=? AND user_id=?")
        .run(conversation.id, userId);
      if (!changes) return fail(404, "Member not found");
    })();
    changed(before, [userId]);
    return c.json(view(c, before.id));
  });

  app.post("/api/conversations/:id/leave", (c) => {
    manage(c);
    const conversation = store.getConversation(c.req.param("id"));
    if (
      !conversation ||
      !channelAccess(store, c.get("user"), conversation).can.visible
    )
      return fail(404, "Conversation not found");
    if (conversation.kind === "dm")
      return fail(400, "You can't leave a direct message");
    const { can } = channel(c, conversation.id);
    if (!can.leave) return fail(400, "You aren't a member of this channel");
    const userId = c.get("user").id;
    store.db
      .query("DELETE FROM members WHERE conversation_id=? AND user_id=?")
      .run(conversation.id, userId);
    changed(conversation, [userId]);
    return c.json({ ok: true });
  });
}
