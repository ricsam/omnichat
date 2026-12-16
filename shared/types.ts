// The account's role on this server: administrators manage accounts,
// authentication and workspaces, and every workspace like its primary owner.
export type Role = "admin" | "member";
// A person's role in one workspace, as in Slack. Guests see only the channels
// they're added to and the people in them.
export type WorkspaceRole = "owner" | "admin" | "member" | "guest";
export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  portrait?: number | null;
  disabled: boolean;
  createdAt: string;
  // Directory listings only: the person's role in each workspace the
  // signed-in person shares with them.
  workspaces?: Record<string, WorkspaceRole>;
}
// "open": anyone with an account on this server can find and join it;
// "invite": owners and admins add people.
export type JoinMode = "invite" | "open";
// "members": everyone except guests; "admins": owners and admins only.
export type PermissionLevel = "members" | "admins";
export interface Workspace {
  id: string;
  name: string;
  description: string;
  // The one owner who can't be removed: transfer primary ownership first.
  primaryOwnerId: string | null;
  joinMode: JoinMode;
  // Who can create channels.
  channelCreation: PermissionLevel;
  // Who can archive and unarchive channels they're in, besides channel
  // managers, owners and admins.
  channelArchiving: PermissionLevel;
  // New accounts, including OIDC sign-ups, join this workspace.
  defaultForNewAccounts: boolean;
  memberCount: number;
  // The signed-in person's role, null when they aren't a member.
  role: WorkspaceRole | null;
  createdAt: string;
}
// A workspace member as its owners and admins see them, suspended accounts
// included.
export interface WorkspaceMember extends User {
  workspaceRole: WorkspaceRole;
  joinedAt: string;
}
// "managers": only channel managers, owners and admins post in the channel;
// everyone can still reply in threads.
export type PostingPermission = "everyone" | "managers";
export interface Conversation {
  id: string;
  kind: "channel" | "dm";
  workspaceId: string;
  name: string;
  topic: string;
  description: string;
  private: boolean;
  memberIds: string[];
  // Channel managers, a subset of memberIds. Empty for DMs.
  managerIds: string[];
  joined: boolean;
  unreadCount: number;
  mentionCount: number;
  firstUnreadId?: string;
  muted: boolean;
  // Archived channels are read-only; their members keep the history.
  archived: boolean;
  archivedAt: string | null;
  // New members of the workspace join default channels.
  defaultChannel: boolean;
  posting: PostingPermission;
  createdBy: string | null;
  createdAt: string;
}
export interface Attachment {
  id: string;
  name: string;
  size: number;
  type: string;
  url: string;
  previewUrl?: string;
  previewWidth?: number;
  previewHeight?: number;
}
export interface Reaction {
  emoji: string;
  userIds: string[];
}
export interface ReplyPreview {
  id: string;
  authorName: string;
  excerpt: string;
}
export interface HuddleState {
  startedAt: string;
  // Null while anyone is connected. Huddles from before Omnichat tracked
  // their end have endedAt equal to startedAt: their length is unknown.
  endedAt: string | null;
  // Everyone who joined, in the order they first joined.
  participantIds: string[];
  // Who is connected now; empty once the huddle has ended.
  activeIds: string[];
  // Members who chose not to answer and have not joined.
  declinedIds: string[];
}
export interface Message {
  id: string;
  conversationId: string;
  author: User;
  markdown: string;
  attachments: Attachment[];
  reactions: Reaction[];
  mentionIds: string[];
  pinned: boolean;
  replyCount: number;
  threadRootId?: string;
  // True for a reply kept in its thread, out of the conversation history.
  threadOnly?: boolean;
  // Absent for normal messages, null when the original was deleted.
  replyTo?: ReplyPreview | null;
  giphyId?: string;
  // Huddle notices keep the boolean for older clients and add their state.
  huddle?: boolean;
  huddleState?: HuddleState;
  createdAt: string;
  editedAt: string | null;
}
export interface OidcProvider {
  id: string;
  label: string;
  issuer: string;
  clientId: string;
  enabled: boolean;
  autoProvision: boolean;
  secretConfigured: boolean;
  testedAt: string | null;
  testSucceeded: boolean;
}
export interface PublicConfig {
  name: string;
  providers: { id: string; label: string }[];
  callsEnabled: boolean;
  mobileOidc: boolean;
  giphyEnabled: boolean;
  maxUploadBytes: number;
  // How this server delivers native push (see docs/push.md). `ios` and
  // `android` mean its own APNs key or Firebase account, for the app that
  // `apns` or `fcm` names; `relay` delivers to the official apps through the
  // push relay. With `rings`, devices can register to ring for new direct
  // message huddles; with `encrypted`, registrations carry a content key and
  // notifications show the sender and text, encrypted for the phone.
  push: {
    ios: boolean;
    android: boolean;
    rings?: boolean;
    encrypted?: boolean;
    apns?: { topic: string; environment: "production" | "sandbox" };
    fcm?: { packageName: string };
    relay?: { url: string; serverKey: string };
  };
}
export type RealtimeEvent =
  | {
      type: "message.created";
      message: Message;
      // Present for a thread-only reply: alert only these members (thread
      // participants and mentions). Other messages alert every member.
      alertIds?: string[];
    }
  | { type: "message.updated"; message: Message }
  | {
      type: "message.deleted";
      conversationId: string;
      messageId: string;
      newRootId?: string;
    }
  | {
      type: "message.reactions";
      conversationId: string;
      messageId: string;
      reactions: Reaction[];
    }
  | { type: "presence.changed"; userId: string; online: boolean }
  | { type: "typing"; userId: string; conversationId: string; typing: boolean }
  | { type: "inbox.changed" }
  | { type: "saved.changed" }
  // The directory changed: conversations, people, workspaces or roles.
  | { type: "conversations.changed" }
  | { type: "ready" };
