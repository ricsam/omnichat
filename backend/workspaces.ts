import type { Database } from "bun:sqlite";
import type { Hono } from "hono";
import { z } from "zod";
import {
  assignableRoles,
  canDeleteWorkspace,
  canEditWorkspace,
  canEditWorkspacePermissions,
  canLeaveWorkspace,
  canManageMembers,
  canRemoveMember,
  canSetRole,
  canTransferOwnership,
} from "../shared/permissions";
import { WORKSPACE_DESCRIPTION_MAX } from "../shared/channels";
import type { User, WorkspaceMember, WorkspaceRole } from "../shared/types";
import { actorFor, channelAccess } from "./access";
import type { RealtimeHub } from "./events";
import {
  type AppContext,
  type AppEnv,
  fail,
  passwordHash,
  rateLimit,
  type RateLimiter,
} from "./security";
import {
  type Store,
  type UserRow,
  type WorkspaceRow,
  id,
  nowIso,
  publicUser,
} from "./store";
import {
  emailSchema,
  idSchema,
  json,
  nameSchema,
  passwordSchema,
} from "./validation";

// Version 8: Slack-style workspaces. One account belongs to any number of
// workspaces with a role in each; every conversation belongs to one
// workspace. Channels gain managers, a topic, archiving, default channels
// (which new members join) and posting permissions.
export const workspaceSchema = `
  CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    primary_owner_id TEXT REFERENCES users(id),
    join_mode TEXT NOT NULL DEFAULT 'invite' CHECK(join_mode IN ('invite','open')),
    channel_creation TEXT NOT NULL DEFAULT 'members' CHECK(channel_creation IN ('members','admins')),
    channel_archiving TEXT NOT NULL DEFAULT 'members' CHECK(channel_archiving IN ('members','admins')),
    default_for_new_accounts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE TABLE workspace_members (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id),
    role TEXT NOT NULL CHECK(role IN ('owner','admin','member','guest')),
    joined_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  );
  CREATE INDEX workspace_members_user ON workspace_members(user_id);
  ALTER TABLE conversations ADD COLUMN workspace_id TEXT REFERENCES workspaces(id);
  ALTER TABLE conversations ADD COLUMN topic TEXT NOT NULL DEFAULT '';
  ALTER TABLE conversations ADD COLUMN created_by TEXT REFERENCES users(id);
  ALTER TABLE conversations ADD COLUMN archived_at TEXT;
  ALTER TABLE conversations ADD COLUMN default_channel INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE conversations ADD COLUMN posting TEXT NOT NULL DEFAULT 'everyone'
    CHECK(posting IN ('everyone','managers'));
  CREATE INDEX conversations_workspace ON conversations(workspace_id);
  ALTER TABLE members ADD COLUMN role TEXT NOT NULL DEFAULT 'member'
    CHECK(role IN ('member','manager'));
`;

/**
 * Everything that existed before workspaces becomes the first workspace,
 * named after WORKSPACE_NAME: every account joins it, administrators as
 * owners, the oldest enabled administrator as its primary owner, and new
 * accounts keep joining it. Exact DM memberships are now unique per
 * workspace. Runs in the migration transaction.
 */
export function migrateToWorkspaces(db: Database, name: string) {
  const users = db
    .query<
      { id: string; role: string; disabled: number; created_at: string },
      []
    >(
      "SELECT id, role, disabled, created_at FROM users ORDER BY created_at, id",
    )
    .all();
  if (!users.length) return;
  const admins = users.filter((u) => u.role === "admin");
  const primary = admins.find((u) => !u.disabled) ?? admins[0];
  const workspaceId = id();
  db.query(
    `INSERT INTO workspaces(id,name,primary_owner_id,join_mode,default_for_new_accounts,created_at)
     VALUES(?,?,?,'invite',1,?)`,
  ).run(workspaceId, name, primary?.id ?? null, users[0]!.created_at);
  db.query(
    `INSERT INTO workspace_members(workspace_id,user_id,role,joined_at)
     SELECT ?, id, CASE role WHEN 'admin' THEN 'owner' ELSE 'member' END, created_at FROM users`,
  ).run(workspaceId);
  db.query("UPDATE conversations SET workspace_id=?").run(workspaceId);
  db.query(
    "UPDATE conversations SET dm_key=? || ':' || dm_key WHERE dm_key IS NOT NULL",
  ).run(workspaceId);
}

export const dmKey = (workspaceId: string, memberIds: string[]) =>
  `${workspaceId}:${[...memberIds].sort().join(",")}`;

/**
 * A new workspace with its creator as primary owner. Workspaces made in the
 * app start with a public, default #general; the first one on a new server
 * starts empty. Call inside a transaction.
 */
export function createWorkspace(
  store: Store,
  options: {
    name: string;
    description?: string;
    ownerId: string;
    defaultForNewAccounts?: boolean;
    general?: boolean;
  },
): WorkspaceRow {
  const workspaceId = id();
  const now = nowIso();
  store.db
    .query(
      `INSERT INTO workspaces(id,name,description,primary_owner_id,default_for_new_accounts,created_at)
       VALUES(?,?,?,?,?,?)`,
    )
    .run(
      workspaceId,
      options.name,
      options.description ?? "",
      options.ownerId,
      Number(options.defaultForNewAccounts ?? false),
      now,
    );
  store.db
    .query(
      "INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES(?,?,'owner',?)",
    )
    .run(workspaceId, options.ownerId, now);
  if (options.general !== false) {
    const channelId = id();
    store.db
      .query(
        `INSERT INTO conversations(id,kind,name,description,private,created_at,workspace_id,created_by,default_channel)
         VALUES(?,'channel','general',?,0,?,?,?,1)`,
      )
      .run(
        channelId,
        "Announcements and conversations with everyone in the workspace.",
        now,
        workspaceId,
        options.ownerId,
      );
    store.db
      .query(
        "INSERT INTO members(conversation_id,user_id,role) VALUES(?,?,'manager')",
      )
      .run(channelId, options.ownerId);
  }
  return store.getWorkspace(workspaceId)!;
}

/** Deletes a workspace with its conversations, messages and files. */
export function deleteWorkspace(store: Store, workspaceId: string) {
  const uploads = store.db.transaction(() => {
    const removed = store.db
      .query<{ id: string }, [string]>(
        "SELECT id FROM conversations WHERE workspace_id=?",
      )
      .all(workspaceId)
      .flatMap(({ id }) => store.deleteConversationRows(id));
    store.db.query("DELETE FROM workspaces WHERE id=?").run(workspaceId);
    return removed;
  })();
  store.removeUploads(uploads);
}

const roleSchema = z.enum(["owner", "admin", "member", "guest"]);
const permissionSchema = z.enum(["members", "admins"]);

export function registerWorkspaces(
  app: Hono<AppEnv>,
  store: Store,
  hub: RealtimeHub,
  limiter: RateLimiter,
) {
  const manage = (c: AppContext) =>
    rateLimit(c, limiter, `manage:${c.get("user").id}`, 120, 60_000);
  /** A workspace the person may see: theirs, an open one, or any for server admins. */
  function visible(c: AppContext, workspaceId: string) {
    const workspace = store.getWorkspace(workspaceId);
    const user = c.get("user");
    if (
      !workspace ||
      (!store.workspaceMember(workspace.id, user.id) &&
        user.role !== "admin" &&
        workspace.join_mode !== "open")
    )
      return fail(404, "Workspace not found");
    return workspace;
  }
  function context(c: AppContext, workspaceId: string) {
    const workspace = visible(c, workspaceId);
    return { workspace, actor: actorFor(store, c.get("user"), workspace) };
  }
  function target(workspace: WorkspaceRow, userId: string) {
    const member = store.workspaceMember(workspace.id, userId);
    if (!member) return fail(404, "Member not found");
    return {
      id: userId,
      role: member.role,
      primaryOwner: workspace.primary_owner_id === userId,
    };
  }
  function memberView(workspaceId: string, userId: string): WorkspaceMember {
    const user = store.getUser(userId)!;
    const member = store.workspaceMember(workspaceId, userId)!;
    return {
      ...publicUser(user),
      workspaces: { [workspaceId]: member.role },
      workspaceRole: member.role,
      joinedAt: member.joined_at,
    };
  }
  // Members refresh their directory; people who just left need it too.
  function changed(workspaceId: string, extra: string[] = []) {
    hub.emitToUsers([...store.workspaceMemberIds(workspaceId), ...extra], {
      type: "conversations.changed",
    });
  }
  /** Channels someone may be added to as they join: ones the adder can see. */
  function joinableChannels(
    c: AppContext,
    workspace: WorkspaceRow,
    channelIds: string[],
  ) {
    return channelIds.map((channelId) => {
      const channel = store.getConversation(channelId);
      if (
        !channel ||
        channel.workspace_id !== workspace.id ||
        channel.kind !== "channel" ||
        channel.archived_at !== null ||
        !channelAccess(store, c.get("user"), channel).can.visible
      )
        return fail(400, "One or more channels are unavailable");
      return channel.id;
    });
  }

  app.get("/api/workspaces", (c) =>
    c.json(workspaceLists(store, c.get("user"))),
  );
  // Everything the web client's sidebar and pickers need, in one snapshot:
  // a change to the directory then costs one request instead of three.
  app.get("/api/directory", (c) => {
    const user = c.get("user");
    return c.json({
      conversations: store.conversations(user.id),
      users: directoryUsers(store, user.id),
      ...workspaceLists(store, user),
    });
  });

  app.post("/api/workspaces", async (c) => {
    manage(c);
    const input = await json(
      c,
      z
        .object({
          name: nameSchema,
          description: z
            .string()
            .trim()
            .max(WORKSPACE_DESCRIPTION_MAX)
            .optional(),
        })
        .strict(),
    );
    const user = c.get("user");
    if (user.role !== "admin")
      return fail(403, "Only server administrators can create workspaces");
    const workspace = store.db.transaction(() =>
      createWorkspace(store, {
        name: input.name,
        description: input.description,
        ownerId: user.id,
      }),
    )();
    hub.emitTo(user.id, { type: "conversations.changed" });
    return c.json({ workspace: store.workspace(workspace, user.id) }, 201);
  });

  app.patch("/api/workspaces/:id", async (c) => {
    manage(c);
    const input = await json(
      c,
      z
        .object({
          name: nameSchema.optional(),
          description: z
            .string()
            .trim()
            .max(WORKSPACE_DESCRIPTION_MAX)
            .optional(),
          joinMode: z.enum(["invite", "open"]).optional(),
          channelCreation: permissionSchema.optional(),
          channelArchiving: permissionSchema.optional(),
          defaultForNewAccounts: z.boolean().optional(),
          primaryOwnerId: idSchema.optional(),
        })
        .strict()
        .refine((v) => Object.keys(v).length > 0),
    );
    const { workspace, actor } = context(c, c.req.param("id"));
    const allowed =
      ((input.name === undefined && input.description === undefined) ||
        canEditWorkspace(actor)) &&
      ((input.joinMode === undefined &&
        input.channelCreation === undefined &&
        input.channelArchiving === undefined) ||
        canEditWorkspacePermissions(actor)) &&
      (input.defaultForNewAccounts === undefined || actor.serverAdmin) &&
      (input.primaryOwnerId === undefined || canTransferOwnership(actor));
    if (!allowed)
      return fail(403, "You don't have permission to change these settings");
    store.db.transaction(() => {
      if (
        input.primaryOwnerId !== undefined &&
        input.primaryOwnerId !== workspace.primary_owner_id
      ) {
        const next = store.workspaceMember(workspace.id, input.primaryOwnerId);
        const account = store.getUser(input.primaryOwnerId);
        if (!next || next.role === "guest" || !account || account.disabled)
          return fail(400, "Choose an active member who isn't a guest");
        store.db
          .query(
            "UPDATE workspace_members SET role='owner' WHERE workspace_id=? AND user_id=?",
          )
          .run(workspace.id, next.user_id);
      }
      store.db
        .query(
          `UPDATE workspaces SET name=?,description=?,join_mode=?,channel_creation=?,
             channel_archiving=?,default_for_new_accounts=?,primary_owner_id=? WHERE id=?`,
        )
        .run(
          input.name ?? workspace.name,
          input.description ?? workspace.description,
          input.joinMode ?? workspace.join_mode,
          input.channelCreation ?? workspace.channel_creation,
          input.channelArchiving ?? workspace.channel_archiving,
          input.defaultForNewAccounts === undefined
            ? workspace.default_for_new_accounts
            : Number(input.defaultForNewAccounts),
          input.primaryOwnerId ?? workspace.primary_owner_id,
          workspace.id,
        );
    })();
    changed(workspace.id);
    return c.json({
      workspace: store.workspace(
        store.getWorkspace(workspace.id)!,
        c.get("user").id,
      ),
    });
  });

  app.delete("/api/workspaces/:id", (c) => {
    manage(c);
    const { workspace, actor } = context(c, c.req.param("id"));
    if (!canDeleteWorkspace(actor))
      return fail(
        403,
        "Only the primary owner or a server administrator can delete a workspace",
      );
    const count = store.db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM workspaces")
      .get()!.n;
    if (count <= 1)
      return fail(409, "Create another workspace before deleting the last one");
    const members = store.workspaceMemberIds(workspace.id);
    deleteWorkspace(store, workspace.id);
    hub.emitToUsers([...members, c.get("user").id], {
      type: "conversations.changed",
    });
    return c.json({ ok: true });
  });

  app.post("/api/workspaces/:id/join", (c) => {
    manage(c);
    const workspace = visible(c, c.req.param("id"));
    const user = c.get("user");
    if (!store.workspaceMember(workspace.id, user.id)) {
      store.db.transaction(() => {
        if (!store.workspaceMember(workspace.id, user.id))
          store.addWorkspaceMember(workspace.id, user.id, "member");
      })();
      changed(workspace.id);
    }
    return c.json({ workspace: store.workspace(workspace, user.id) });
  });

  app.post("/api/workspaces/:id/leave", (c) => {
    manage(c);
    const { workspace, actor } = context(c, c.req.param("id"));
    if (!actor.role) return fail(404, "Workspace not found");
    if (!canLeaveWorkspace(actor))
      return fail(
        409,
        "Transfer primary ownership to someone else before leaving",
      );
    store.db.transaction(() =>
      store.removeWorkspaceMember(workspace.id, actor.id),
    )();
    changed(workspace.id, [actor.id]);
    return c.json({ ok: true });
  });

  app.get("/api/workspaces/:id/members", (c) => {
    const { workspace, actor } = context(c, c.req.param("id"));
    if (!canManageMembers(actor))
      return fail(403, "Owner or admin access required");
    const members = store.db
      .query<{ user_id: string }, [string]>(
        `SELECT w.user_id FROM workspace_members w JOIN users u ON u.id=w.user_id
         WHERE w.workspace_id=? ORDER BY u.name COLLATE NOCASE, u.id`,
      )
      .all(workspace.id)
      .map((m) => memberView(workspace.id, m.user_id));
    return c.json({ members });
  });

  app.post("/api/workspaces/:id/members", async (c) => {
    manage(c);
    const input = await json(
      c,
      z
        .object({
          email: emailSchema,
          role: roleSchema,
          name: nameSchema.optional(),
          password: passwordSchema.optional(),
          channelIds: z.array(idSchema).max(100).optional(),
        })
        .strict(),
    );
    const { workspace, actor } = context(c, c.req.param("id"));
    if (
      !canManageMembers(actor) ||
      !assignableRoles(actor).includes(input.role)
    )
      return fail(403, "You can't add people with this role");
    const channelIds = joinableChannels(c, workspace, [
      ...new Set(input.channelIds ?? []),
    ]);
    const existing = store.getUserByEmail(input.email);
    // Hash outside the transaction, then check everything again inside it.
    const hash =
      !existing && input.name && input.password
        ? await passwordHash(input.password)
        : null;
    const result = store.db.transaction(() => {
      const current = actorFor(store, c.get("user"), workspace);
      if (
        !store.getWorkspace(workspace.id) ||
        !canManageMembers(current) ||
        !assignableRoles(current).includes(input.role)
      )
        return fail(403, "You can't add people with this role");
      let account: UserRow | null = store.getUserByEmail(input.email);
      let created = false;
      if (!account) {
        if (!hash)
          return fail(
            400,
            "No account uses this email. Add a name and an initial password to create one.",
          );
        account = store.createUser(input.email, input.name!, hash, "member");
        created = true;
      } else if (account.disabled)
        return fail(400, "This account is suspended");
      if (store.workspaceMember(workspace.id, account.id))
        return fail(409, "This person is already a member");
      store.addWorkspaceMember(
        workspace.id,
        account.id,
        input.role,
        channelIds,
      );
      return { userId: account.id, created };
    })();
    changed(workspace.id);
    return c.json(
      {
        member: memberView(workspace.id, result.userId),
        created: result.created,
      },
      201,
    );
  });

  app.patch("/api/workspaces/:id/members/:userId", async (c) => {
    manage(c);
    const { role } = await json(c, z.object({ role: roleSchema }).strict());
    const { workspace, actor } = context(c, c.req.param("id"));
    const userId = c.req.param("userId");
    const person = target(workspace, userId);
    if (person.role !== role) {
      if (!canSetRole(actor, person, role))
        return fail(403, "You can't change this person's role");
      store.db.transaction(() => {
        store.db
          .query(
            "UPDATE workspace_members SET role=? WHERE workspace_id=? AND user_id=?",
          )
          .run(role, workspace.id, userId);
        // Guests can't manage channels.
        if (role === "guest")
          store.db
            .query(
              `UPDATE members SET role='member' WHERE user_id=? AND conversation_id IN
                 (SELECT id FROM conversations WHERE workspace_id=?)`,
            )
            .run(userId, workspace.id);
      })();
      changed(workspace.id);
    } else if (!canManageMembers(actor))
      return fail(403, "You can't change this person's role");
    return c.json({ member: memberView(workspace.id, userId) });
  });

  app.delete("/api/workspaces/:id/members/:userId", (c) => {
    manage(c);
    const { workspace, actor } = context(c, c.req.param("id"));
    const userId = c.req.param("userId");
    if (!canRemoveMember(actor, target(workspace, userId)))
      return fail(403, "You can't remove this person");
    store.db.transaction(() =>
      store.removeWorkspaceMember(workspace.id, userId),
    )();
    changed(workspace.id, [userId]);
    return c.json({ ok: true });
  });
}

/** The person's workspaces in the order they joined, and those they may join. */
export function workspaceLists(store: Store, user: UserRow) {
  const mine = store
    .workspaceMemberships(user.id)
    .map((m) => store.getWorkspace(m.workspace_id)!);
  const joinable = store.db
    .query<WorkspaceRow, [string, number]>(
      `SELECT * FROM workspaces w
       WHERE NOT EXISTS(SELECT 1 FROM workspace_members m WHERE m.workspace_id=w.id AND m.user_id=?)
         AND (?=1 OR w.join_mode='open')
       ORDER BY w.name COLLATE NOCASE, w.id`,
    )
    .all(user.id, Number(user.role === "admin"));
  return {
    workspaces: mine.map((w) => store.workspace(w, user.id)),
    joinable: joinable.map((w) => store.workspace(w, user.id)),
  };
}

/**
 * Everyone in the person's workspaces (in one with workspaceId), with their
 * role in each; guests see only the people in their conversations.
 */
export function directoryUsers(
  store: Store,
  viewerId: string,
  workspaceId?: string,
): User[] {
  const roles = new Map<string, Record<string, WorkspaceRole>>();
  for (const membership of store.workspaceMemberships(viewerId)) {
    if (workspaceId !== undefined && membership.workspace_id !== workspaceId)
      continue;
    const rows = store.db
      .query<{ user_id: string; role: WorkspaceRole }, [string]>(
        "SELECT user_id, role FROM workspace_members WHERE workspace_id=?",
      )
      .all(membership.workspace_id);
    const visible = new Set(
      visibleTo(
        store,
        membership.workspace_id,
        viewerId,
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
  return store
    .users()
    .filter((u) => !u.disabled && roles.has(u.id))
    .map((u) => ({ ...publicUser(u), workspaces: roles.get(u.id) }));
}

/** The workspace a client that doesn't name one means: the person's first. */
export function defaultWorkspace(store: Store, userId: string) {
  const first = store.workspaceMemberships(userId)[0];
  return first ? store.getWorkspace(first.workspace_id) : null;
}

/** People a guest can see in a workspace: those in their conversations. */
export function visibleTo(
  store: Store,
  workspaceId: string,
  viewerId: string,
  role: WorkspaceRole,
  userIds: string[],
) {
  if (role !== "guest") return userIds;
  const seen = new Set(
    store.db
      .query<{ user_id: string }, [string, string]>(
        `SELECT DISTINCT b.user_id FROM members a
         JOIN conversations c ON c.id=a.conversation_id AND c.workspace_id=?
         JOIN members b ON b.conversation_id=a.conversation_id WHERE a.user_id=?`,
      )
      .all(workspaceId, viewerId)
      .map((r) => r.user_id),
  );
  return userIds.filter((userId) => userId === viewerId || seen.has(userId));
}
