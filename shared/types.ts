export type Role = "admin" | "member";
export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  portrait?: number | null;
  disabled: boolean;
  createdAt: string;
}
export interface Conversation {
  id: string;
  kind: "channel" | "dm";
  name: string;
  description: string;
  private: boolean;
  memberIds: string[];
  joined: boolean;
  unreadCount: number;
  mentionCount: number;
  firstUnreadId?: string;
  muted: boolean;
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
  // Which native push providers are configured. With `rings`, devices can
  // register to ring for new direct message huddles (see docs/push.md).
  push: { ios: boolean; android: boolean; rings?: boolean };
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
  | { type: "conversations.changed" }
  | { type: "ready" };
