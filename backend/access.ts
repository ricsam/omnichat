// The server side of shared/permissions.ts: who someone is in a workspace,
// and what they may do with a conversation, read fresh from the database on
// every request.
import {
  type Actor,
  channelAbilities,
  type ChannelAbilities,
} from "../shared/permissions";
import { fail } from "./security";
import type { ConversationRow, Store, UserRow, WorkspaceRow } from "./store";

export function actorFor(
  store: Store,
  user: UserRow,
  workspace: WorkspaceRow,
): Actor {
  return {
    id: user.id,
    serverAdmin: user.role === "admin",
    role: store.workspaceMember(workspace.id, user.id)?.role ?? null,
    primaryOwner: workspace.primary_owner_id === user.id,
  };
}

export interface ChannelAccess {
  workspace: WorkspaceRow;
  actor: Actor;
  member: boolean;
  manager: boolean;
  can: ChannelAbilities;
}

export function channelAccess(
  store: Store,
  user: UserRow,
  conversation: ConversationRow,
): ChannelAccess {
  const workspace = store.getWorkspace(conversation.workspace_id);
  if (!workspace) return fail(404, "Conversation not found");
  const actor = actorFor(store, user, workspace);
  const member = store.isMember(conversation.id, user.id);
  const manager = member && store.isManager(conversation.id, user.id);
  return {
    workspace,
    actor,
    member,
    manager,
    can: channelAbilities(
      actor,
      {
        kind: conversation.kind,
        private: Boolean(conversation.private),
        archived: conversation.archived_at !== null,
        posting: conversation.posting,
        member,
        manager,
      },
      { channelArchiving: workspace.channel_archiving },
    ),
  };
}

/** Fails with 403 when the conversation is an archived channel. */
export function writable(conversation: ConversationRow) {
  if (conversation.archived_at !== null)
    return fail(403, "This channel is archived");
}
