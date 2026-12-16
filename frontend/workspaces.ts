import {
  channelAbilities,
  type Actor,
  type ChannelState,
} from "../shared/permissions";
import type {
  Conversation,
  User,
  Workspace,
  WorkspaceRole,
} from "../shared/types";
import { fold } from "./search";

/** The signed-in person as they act in one workspace. */
export function workspaceActor(
  user: Pick<User, "id" | "role">,
  workspace?: Pick<Workspace, "role" | "primaryOwnerId">,
): Actor {
  return {
    id: user.id,
    serverAdmin: user.role === "admin",
    role: workspace?.role ?? null,
    primaryOwner: workspace?.primaryOwnerId === user.id,
  };
}

export const channelState = (
  conversation: Conversation,
  userId: string,
): ChannelState => ({
  kind: conversation.kind,
  private: conversation.private,
  archived: conversation.archived,
  posting: conversation.posting,
  member: conversation.joined,
  manager: conversation.managerIds.includes(userId),
});

/** What the actor can do with a conversation of their current workspace. */
export const abilitiesFor = (
  actor: Actor,
  conversation: Conversation,
  workspace?: Pick<Workspace, "channelArchiving">,
) =>
  channelAbilities(
    actor,
    channelState(conversation, actor.id),
    // The server's default, for the moment before workspaces have loaded.
    workspace ?? { channelArchiving: "members" },
  );

/** A person's role in a workspace, from the directory. */
export const workspaceRole = (
  person: Pick<User, "workspaces"> | undefined,
  workspaceId: string,
): WorkspaceRole | undefined => person?.workspaces?.[workspaceId];

/** The people in a workspace, as far as the directory shows them. */
export const workspaceMembers = <T extends Pick<User, "workspaces">>(
  people: readonly T[],
  workspaceId: string,
) => people.filter((person) => workspaceRole(person, workspaceId));

/**
 * Whether a workspace needs attention: mentions, and unread messages in
 * conversations that aren't muted. Archived channels and previews count
 * for nothing.
 */
export function workspaceActivity(
  conversations: readonly Conversation[],
  workspaceId: string,
) {
  let mentions = 0;
  let unread = false;
  for (const c of conversations) {
    if (c.workspaceId !== workspaceId || !c.joined || c.archived) continue;
    mentions += c.mentionCount;
    if (c.unreadCount > 0 && !c.muted) unread = true;
  }
  return { mentions, unread };
}

/**
 * Where a workspace opens: its first joined conversation that isn't
 * archived, else a public channel to preview.
 */
export function homeRoom(
  conversations: readonly Conversation[],
  workspaceId: string,
) {
  const rooms = conversations.filter(
    (c) => c.workspaceId === workspaceId && !c.archived,
  );
  return (
    rooms.find((c) => c.joined) ??
    rooms.find((c) => c.kind === "channel" && !c.private)
  );
}

/**
 * The sidebar of a workspace: the conversations people are in and use, as
 * in Slack, and the open one even when it's a preview or archived. Other
 * channels are in the channel browser.
 */
export const sidebarConversations = (
  conversations: readonly Conversation[],
  workspaceId: string,
  selectedId: string | null,
) =>
  conversations.filter(
    (c) =>
      c.workspaceId === workspaceId &&
      ((c.joined && !c.archived) || c.id === selectedId),
  );

/**
 * The channel browser: a workspace's channels whose name, topic or
 * description has every word of the query, archived ones only on request,
 * by name.
 */
export function browseChannels(
  conversations: readonly Conversation[],
  workspaceId: string,
  query: string,
  showArchived: boolean,
) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  return conversations
    .filter(
      (c) =>
        c.kind === "channel" &&
        c.workspaceId === workspaceId &&
        (showArchived || !c.archived) &&
        words.every((word) =>
          fold(`${c.name} ${c.topic} ${c.description}`).includes(word),
        ),
    )
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export const longDate = (date: string) =>
  new Date(date).toLocaleDateString([], {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
