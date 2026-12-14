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
export interface Message {
  id: string;
  conversationId: string;
  author: User;
  markdown: string;
  attachments: Attachment[];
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
  maxUploadBytes: number;
}
export type RealtimeEvent =
  | { type: "message.created" | "message.updated"; message: Message }
  | { type: "message.deleted"; conversationId: string; messageId: string }
  | { type: "conversations.changed" }
  | { type: "ready" };
