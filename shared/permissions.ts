// Who may do what in a workspace and its channels, following Slack's model.
// The server enforces these rules; the web client uses the same functions to
// decide which controls to show.
import type {
  PermissionLevel,
  PostingPermission,
  WorkspaceRole,
} from "./types";

/** The person acting, in one workspace. */
export interface Actor {
  id: string;
  // Server administrators manage every workspace like its primary owner,
  // but still see private channels and DMs only when they're members.
  serverAdmin: boolean;
  // Their role in the workspace, null when they aren't a member.
  role: WorkspaceRole | null;
  primaryOwner: boolean;
}

/** A workspace member whose role or membership someone wants to change. */
export interface Target {
  id: string;
  role: WorkspaceRole;
  primaryOwner: boolean;
}

export const workspaceRoles: readonly WorkspaceRole[] = [
  "owner",
  "admin",
  "member",
  "guest",
];

export const roleLabel = (role: WorkspaceRole, primaryOwner = false) =>
  primaryOwner
    ? "Primary owner"
    : { owner: "Owner", admin: "Admin", member: "Member", guest: "Guest" }[
        role
      ];

/** Owners, admins and server administrators. */
export const isWorkspaceAdmin = (actor: Actor) =>
  actor.serverAdmin || actor.role === "owner" || actor.role === "admin";

/** Owners and server administrators. */
export const isWorkspaceOwner = (actor: Actor) =>
  actor.serverAdmin || actor.role === "owner";

/** The primary owner and server administrators. */
export const isPrimaryOwner = (actor: Actor) =>
  actor.serverAdmin || (actor.role === "owner" && actor.primaryOwner);

const isGuest = (actor: Actor) => !actor.serverAdmin && actor.role === "guest";

/** Renaming the workspace and editing its description. */
export const canEditWorkspace = isWorkspaceAdmin;
/** Join mode, channel creation and archiving permissions. */
export const canEditWorkspacePermissions = isWorkspaceOwner;
/** Deleting the workspace and transferring primary ownership. */
export const canDeleteWorkspace = isPrimaryOwner;
export const canTransferOwnership = isPrimaryOwner;
/** Adding people to the workspace and seeing its full member list. */
export const canManageMembers = isWorkspaceAdmin;

/** The roles `actor` can give someone they add to the workspace. */
export function assignableRoles(actor: Actor): WorkspaceRole[] {
  if (isWorkspaceOwner(actor)) return [...workspaceRoles];
  if (actor.role === "admin") return ["admin", "member", "guest"];
  return [];
}

/**
 * Slack's hierarchy: the primary owner changes anyone's role; owners promote
 * people to owner and change admins, members and guests, but not other
 * owners; admins promote members and guests to admin and switch them between
 * member and guest. Nobody changes their own role or the primary owner's.
 */
export function canSetRole(
  actor: Actor,
  target: Target,
  next: WorkspaceRole,
): boolean {
  if (target.primaryOwner || target.role === next) return false;
  if (target.id === actor.id && !actor.serverAdmin) return false;
  if (isPrimaryOwner(actor)) return true;
  if (actor.role === "owner") return target.role !== "owner";
  if (actor.role === "admin")
    return (
      (target.role === "member" || target.role === "guest") && next !== "owner"
    );
  return false;
}

/**
 * Admins remove members and guests, owners also admins, and the primary
 * owner anyone else. The primary owner can't be removed. People leave
 * instead of removing themselves.
 */
export function canRemoveMember(actor: Actor, target: Target): boolean {
  if (target.primaryOwner || target.id === actor.id) return false;
  if (isPrimaryOwner(actor)) return true;
  if (actor.role === "owner") return target.role !== "owner";
  if (actor.role === "admin")
    return target.role === "member" || target.role === "guest";
  return false;
}

/** Anyone but the primary owner can leave a workspace. */
export const canLeaveWorkspace = (actor: Actor) =>
  actor.role !== null && !(actor.role === "owner" && actor.primaryOwner);

/** Guests can't browse a workspace's channels: they only see their own. */
export const canBrowseChannels = (actor: Actor) =>
  actor.serverAdmin || (actor.role !== null && actor.role !== "guest");

export function canCreateChannel(
  actor: Actor,
  workspace: { channelCreation: PermissionLevel },
) {
  if (isWorkspaceAdmin(actor)) return true;
  if (actor.role === null || isGuest(actor)) return false;
  return workspace.channelCreation === "members";
}

/** A conversation as the acting person relates to it. */
export interface ChannelState {
  kind: "channel" | "dm";
  private: boolean;
  archived: boolean;
  posting: PostingPermission;
  // Whether the acting person is a member, and a channel manager.
  member: boolean;
  manager: boolean;
}

export type ChannelAbilities = ReturnType<typeof channelAbilities>;

/**
 * What `actor` can do with a conversation. Private channels and DMs exist
 * only for their members, owners and admins included. Archived channels are
 * read-only until someone unarchives them.
 */
export function channelAbilities(
  actor: Actor,
  channel: ChannelState,
  workspace: { channelArchiving: PermissionLevel },
) {
  const isChannel = channel.kind === "channel";
  const admin = isWorkspaceAdmin(actor);
  const guest = isGuest(actor);
  const inWorkspace = actor.role !== null || actor.serverAdmin;
  const visible =
    channel.member || (isChannel && !channel.private && !guest && inWorkspace);
  const open = visible && !channel.archived;
  // Channel managers, owners and admins manage a channel's settings.
  const manage = isChannel && open && (channel.manager || admin);
  const archivers =
    channel.manager ||
    admin ||
    (channel.member && !guest && workspace.channelArchiving === "members");
  return {
    visible,
    join:
      isChannel &&
      !channel.private &&
      !channel.archived &&
      !channel.member &&
      !guest &&
      actor.role !== null,
    leave: isChannel && channel.member,
    // A top-level message, or a reply also sent to the conversation.
    post:
      open &&
      channel.member &&
      (!isChannel ||
        channel.posting === "everyone" ||
        channel.manager ||
        admin),
    // A reply kept in its thread.
    reply: open && channel.member,
    rename: manage,
    // Topic and description: any member, as in Slack.
    editDetails: isChannel && open && (channel.member || admin),
    makePrivate: manage && !channel.private,
    // Making private history public is for owners in the channel.
    makePublic:
      isChannel &&
      open &&
      channel.private &&
      channel.member &&
      isWorkspaceOwner(actor),
    setPosting: manage,
    setDefault: isChannel && open && !channel.private && admin,
    archive: isChannel && visible && !channel.archived && archivers,
    unarchive: isChannel && visible && channel.archived && archivers,
    delete: isChannel && visible && admin,
    addMembers:
      isChannel &&
      open &&
      ((channel.member && !guest) || (admin && !channel.private)),
    // Only owners and admins give guests access to more channels.
    addGuests: isChannel && open && admin,
    // Public channels: managers, owners and admins. Private channels: also
    // any member, as Slack allows by default.
    removeMembers:
      isChannel &&
      open &&
      (admin ||
        channel.manager ||
        (channel.private && channel.member && !guest)),
    setManagers: manage,
  };
}
