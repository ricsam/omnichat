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
  huddle?: boolean;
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
  push: { ios: boolean; android: boolean };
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
