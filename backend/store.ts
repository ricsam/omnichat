import { Database } from "bun:sqlite";
import { mkdirSync, chmodSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type {
  Attachment,
  Conversation,
  Message,
  Reaction,
  OidcProvider,
  User,
} from "../shared/types";
import type { Config } from "./config";
import { replyPreview } from "../shared/replies";
import { inboxSchema, inboxFor, mentionIds } from "./inbox";
import { isPinned, librarySchema } from "./library";
import { threadInfo, threadSchema, threadVisibilitySchema } from "./threads";
import { pushRelaySchema, pushRingSchema, pushSchema } from "./push";
import { huddleSchema, huddleState } from "./huddles";

export interface UserRow {
  id: string;
  email: string;
  name: string;
  role: "admin" | "member";
  portrait: number | null;
  disabled: number;
  password_hash: string | null;
  created_at: string;
}
export interface ProviderRow {
  id: string;
  label: string;
  issuer: string;
  client_id: string;
  client_secret: string;
  enabled: number;
  auto_provision: number;
  tested_at: string | null;
  test_succeeded: number;
  revision: number;
}
export interface ConversationRow {
  id: string;
  kind: "channel" | "dm";
  name: string;
  description: string;
  private: number;
  dm_key: string | null;
  created_at: string;
}
export interface MessageRow {
  id: string;
  conversation_id: string;
  author_id: string;
  markdown: string;
  giphy_id: string | null;
  created_at: string;
  edited_at: string | null;
  seq: number;
}
export interface AttachmentRow {
  id: string;
  conversation_id: string;
  uploader_id: string;
  message_id: string | null;
  name: string;
  size: number;
  type: string;
  preview_width: number | null;
  preview_height: number | null;
  created_at: string;
}
export interface SessionRow {
  token_hash: string;
  user_id: string;
  expires_at: number;
}
export interface OidcTransactionRow {
  state_hash: string;
  browser_hash: string;
  provider_id: string;
  revision: number;
  encrypted: string;
  expires_at: number;
}

export const nowIso = () => new Date().toISOString();
export const id = () => crypto.randomUUID();
export const publicUser = (u: UserRow): User => ({
  id: u.id,
  email: u.email,
  name: u.name,
  role: u.role,
  portrait: u.portrait,
  disabled: Boolean(u.disabled),
  createdAt: u.created_at,
});
export const publicProvider = (p: ProviderRow): OidcProvider => ({
  id: p.id,
  label: p.label,
  issuer: p.issuer,
  clientId: p.client_id,
  enabled: Boolean(p.enabled),
  autoProvision: Boolean(p.auto_provision),
  secretConfigured: Boolean(p.client_secret),
  testedAt: p.tested_at,
  testSucceeded: Boolean(p.test_succeeded),
});
export const publicAttachment = (a: AttachmentRow): Attachment => ({
  id: a.id,
  name: a.name,
  size: a.size,
  type: a.type,
  url: `/api/files/${a.id}`,
  ...(a.preview_width && a.preview_height
    ? {
        previewUrl: `/api/files/${a.id}/preview`,
        previewWidth: a.preview_width,
        previewHeight: a.preview_height,
      }
    : {}),
});

export class Store {
  readonly db: Database;
  readonly uploadsDir: string;
  constructor(readonly config: Config) {
    mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    this.uploadsDir = join(config.dataDir, "uploads");
    mkdirSync(this.uploadsDir, { recursive: true, mode: 0o700 });
    const path = join(config.dataDir, "omnichat.sqlite");
    this.db = new Database(path, { create: true, strict: true });
    chmodSync(path, 0o600);
    this.db
      .exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, email TEXT NOT NULL COLLATE NOCASE UNIQUE, name TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('admin','member')), disabled INTEGER NOT NULL DEFAULT 0,
        password_hash TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
      CREATE TABLE IF NOT EXISTS providers (
        id TEXT PRIMARY KEY, label TEXT NOT NULL, issuer TEXT NOT NULL, client_id TEXT NOT NULL,
        client_secret TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, auto_provision INTEGER NOT NULL DEFAULT 0,
        tested_at TEXT, test_succeeded INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS identities (
        provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
        issuer TEXT NOT NULL, subject TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id),
        PRIMARY KEY(provider_id,issuer,subject)
      );
      CREATE TABLE IF NOT EXISTS oidc_transactions (
        state_hash TEXT PRIMARY KEY, browser_hash TEXT NOT NULL, provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL, encrypted TEXT NOT NULL, expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mobile_login_codes (
        code_hash TEXT PRIMARY KEY, challenge TEXT NOT NULL, state_hash TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL, expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('channel','dm')), name TEXT NOT NULL,
        description TEXT NOT NULL, private INTEGER NOT NULL, dm_key TEXT UNIQUE, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS members (
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id), PRIMARY KEY(conversation_id,user_id)
      );
      CREATE INDEX IF NOT EXISTS members_user ON members(user_id);
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, conversation_id TEXT NOT NULL REFERENCES conversations(id),
        author_id TEXT NOT NULL REFERENCES users(id), markdown TEXT NOT NULL, created_at TEXT NOT NULL, edited_at TEXT
      );
      CREATE INDEX IF NOT EXISTS messages_conversation ON messages(conversation_id,seq);
      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id), uploader_id TEXT NOT NULL REFERENCES users(id),
        message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
        name TEXT NOT NULL, size INTEGER NOT NULL, type TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS attachments_message ON attachments(message_id);
      CREATE INDEX IF NOT EXISTS attachments_pending ON attachments(created_at) WHERE message_id IS NULL;
    `);
    // New and existing databases share the same migrations. Old uploads stay download-only.
    this.db.transaction(() => {
      const version = this.db
        .query<{ user_version: number }, []>("PRAGMA user_version")
        .get()!.user_version;
      if (version < 1)
        this.db.exec(`
          ALTER TABLE users ADD COLUMN portrait INTEGER CHECK(portrait IN (1,2,3,4,5,6));
          ALTER TABLE attachments ADD COLUMN preview_width INTEGER;
          ALTER TABLE attachments ADD COLUMN preview_height INTEGER;
          PRAGMA user_version=1;
        `);
      if (version < 2)
        this.db.exec(`
          ALTER TABLE messages ADD COLUMN giphy_id TEXT;
          CREATE TABLE message_replies (
            message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
            parent_id TEXT REFERENCES messages(id) ON DELETE SET NULL
          );
          CREATE INDEX replies_parent ON message_replies(parent_id);
          CREATE TABLE reactions (
            message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
            emoji TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id),
            PRIMARY KEY(message_id, emoji, user_id)
          );
          CREATE TABLE huddle_starts (
            room_sid TEXT PRIMARY KEY,
            message_id TEXT UNIQUE REFERENCES messages(id) ON DELETE SET NULL
          );
          PRAGMA user_version=2;
        `);
      if (version < 3) {
        this.db.exec(inboxSchema);
        this.db.exec(librarySchema);
        this.db.exec(threadSchema);
        this.db.exec(pushSchema);
        this.db.exec("PRAGMA user_version=3");
      }
      if (version < 4) {
        this.db.exec(threadVisibilitySchema);
        this.db.exec("PRAGMA user_version=4");
      }
      if (version < 5) {
        this.db.exec(huddleSchema);
        this.db.exec("PRAGMA user_version=5");
      }
      if (version < 6) {
        this.db.exec(pushRingSchema);
        this.db.exec("PRAGMA user_version=6");
      }
      if (version < 7) {
        this.db.exec(pushRelaySchema);
        this.db.exec("PRAGMA user_version=7");
      }
    })();
  }
  close() {
    this.db.close();
  }
  getUser(userId: string): UserRow | null {
    return this.db
      .query<UserRow, [string]>("SELECT * FROM users WHERE id=?")
      .get(userId);
  }
  getUserByEmail(email: string): UserRow | null {
    return this.db
      .query<UserRow, [string]>(
        "SELECT * FROM users WHERE email=? COLLATE NOCASE",
      )
      .get(email);
  }
  users(): UserRow[] {
    return this.db
      .query<UserRow, []>("SELECT * FROM users ORDER BY name COLLATE NOCASE,id")
      .all();
  }
  createUser(
    email: string,
    name: string,
    passwordHash: string | null,
    role: UserRow["role"] = "member",
  ): UserRow {
    const userId = id();
    this.db
      .query(
        "INSERT INTO users(id,email,name,role,password_hash,created_at) VALUES(?,?,?,?,?,?)",
      )
      .run(userId, email.toLowerCase(), name, role, passwordHash, nowIso());
    return this.getUser(userId)!;
  }
  getProvider(providerId: string): ProviderRow | null {
    return this.db
      .query<ProviderRow, [string]>("SELECT * FROM providers WHERE id=?")
      .get(providerId);
  }
  providers(): ProviderRow[] {
    return this.db
      .query<ProviderRow, []>("SELECT * FROM providers ORDER BY label,id")
      .all();
  }
  getConversation(conversationId: string): ConversationRow | null {
    return this.db
      .query<ConversationRow, [string]>(
        "SELECT * FROM conversations WHERE id=?",
      )
      .get(conversationId);
  }
  isMember(conversationId: string, userId: string): boolean {
    return Boolean(
      this.db
        .query("SELECT 1 FROM members WHERE conversation_id=? AND user_id=?")
        .get(conversationId, userId),
    );
  }
  memberIds(conversationId: string): string[] {
    return this.db
      .query<{ user_id: string }, [string]>(
        "SELECT user_id FROM members WHERE conversation_id=? ORDER BY user_id",
      )
      .all(conversationId)
      .map((m) => m.user_id);
  }
  conversation(row: ConversationRow, userId: string): Conversation {
    const memberIds = this.memberIds(row.id);
    return {
      id: row.id,
      kind: row.kind,
      name: row.name,
      description: row.description,
      private: Boolean(row.private),
      memberIds,
      joined: memberIds.includes(userId),
      ...inboxFor(this, row.id, userId),
      createdAt: row.created_at,
    };
  }
  conversations(userId: string): Conversation[] {
    return this.db
      .query<ConversationRow, [string]>(
        `SELECT c.* FROM conversations c WHERE (c.kind='channel' AND c.private=0) OR EXISTS(SELECT 1 FROM members m WHERE m.conversation_id=c.id AND m.user_id=?) ORDER BY c.created_at,c.id`,
      )
      .all(userId)
      .map((c) => this.conversation(c, userId));
  }
  getMessage(messageId: string): MessageRow | null {
    return this.db
      .query<MessageRow, [string]>("SELECT * FROM messages WHERE id=?")
      .get(messageId);
  }
  getAttachment(attachmentId: string): AttachmentRow | null {
    return this.db
      .query<AttachmentRow, [string]>("SELECT * FROM attachments WHERE id=?")
      .get(attachmentId);
  }
  reactions(messageId: string): Reaction[] {
    const groups = new Map<string, string[]>();
    const rows = this.db
      .query<{ emoji: string; user_id: string }, [string]>(
        "SELECT emoji,user_id FROM reactions WHERE message_id=? ORDER BY rowid",
      )
      .all(messageId);
    for (const { emoji, user_id } of rows) {
      const users = groups.get(emoji);
      if (users) users.push(user_id);
      else groups.set(emoji, [user_id]);
    }
    return Array.from(groups, ([emoji, userIds]) => ({ emoji, userIds }));
  }
  isHuddle(messageId: string) {
    return Boolean(
      this.db.query("SELECT 1 FROM huddles WHERE message_id=?").get(messageId),
    );
  }
  private content(m: MessageRow) {
    return {
      id: m.id,
      author: publicUser(this.getUser(m.author_id)!),
      markdown: m.markdown,
      giphyId: m.giphy_id ?? undefined,
      huddle: this.isHuddle(m.id) || undefined,
    };
  }
  message(m: MessageRow): Message {
    const reply = this.db
      .query<{ parent_id: string | null }, [string]>(
        "SELECT parent_id FROM message_replies WHERE message_id=?",
      )
      .get(m.id);
    const parent = reply?.parent_id ? this.getMessage(reply.parent_id) : null;
    return {
      ...this.content(m),
      conversationId: m.conversation_id,
      reactions: this.reactions(m.id),
      mentionIds: mentionIds(this, m.id),
      pinned: isPinned(this, m.id),
      ...threadInfo(this, m.id),
      huddleState: huddleState(this, m.id),
      replyTo: !reply
        ? undefined
        : parent?.conversation_id === m.conversation_id
          ? replyPreview(this.content(parent))
          : null,
      attachments: this.db
        .query<AttachmentRow, [string]>(
          "SELECT * FROM attachments WHERE message_id=? ORDER BY created_at,id",
        )
        .all(m.id)
        .map(publicAttachment),
      createdAt: m.created_at,
      editedAt: m.edited_at,
    };
  }
  revokeSessions(userId: string) {
    this.db.query("DELETE FROM sessions WHERE user_id=?").run(userId);
    this.db.query("DELETE FROM mobile_login_codes WHERE user_id=?").run(userId);
  }
  filePath(attachmentId: string, variant: "original" | "preview") {
    return join(
      this.uploadsDir,
      variant === "preview" ? `${attachmentId}.webp` : attachmentId,
    );
  }
  removeFiles(attachmentId: string, hasPreview: boolean) {
    // Only remove exact, generated filenames owned by this upload.
    if (!/^[0-9a-f-]{36}$/.test(attachmentId)) return false;
    const paths = [this.filePath(attachmentId, "original")];
    if (hasPreview) paths.push(this.filePath(attachmentId, "preview"));
    let removed = true;
    for (const path of paths) {
      try {
        unlinkSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") removed = false;
      }
    }
    return removed;
  }
  prune() {
    this.db.query("DELETE FROM sessions WHERE expires_at<=?").run(Date.now());
    this.db
      .query("DELETE FROM oidc_transactions WHERE expires_at<=?")
      .run(Date.now());
    this.db
      .query("DELETE FROM mobile_login_codes WHERE expires_at<=?")
      .run(Date.now());
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const stale = this.db
      .query<AttachmentRow, [string]>(
        "SELECT * FROM attachments WHERE message_id IS NULL AND created_at<?",
      )
      .all(cutoff);
    for (const attachment of stale) {
      if (!this.removeFiles(attachment.id, attachment.preview_width !== null))
        continue;
      this.db
        .query("DELETE FROM attachments WHERE id=? AND message_id IS NULL")
        .run(attachment.id);
    }
  }
}

export async function createStore(config: Config): Promise<Store> {
  const store = new Store(config);
  try {
    if (store.users().length === 0) {
      if (!config.bootstrap)
        throw new Error(
          "Empty database requires BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD",
        );
      const { email, password, name } = config.bootstrap;
      if (
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        email.length > 254 ||
        !name ||
        name.length > 100 ||
        password.length < 12 ||
        password.length > 1024
      ) {
        throw new Error(
          "Bootstrap email/name/password is invalid (password minimum 12 characters)",
        );
      }
      const hash = await Bun.password.hash(password, {
        algorithm: "argon2id",
        memoryCost: 19456,
        timeCost: 2,
      });
      // Re-check synchronously inside the transaction after hashing.
      store.db.transaction(() => {
        if (!store.users().length)
          store.createUser(email.trim(), name, hash, "admin");
      })();
    }
    store.prune();
    return store;
  } catch (error) {
    store.close();
    throw error;
  }
}
