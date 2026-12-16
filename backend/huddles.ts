import type { Hono } from "hono";
import {
  AccessToken,
  ParticipantInfo_State,
  RoomServiceClient,
} from "livekit-server-sdk";
import type { HuddleState } from "../shared/types";
import type { Config } from "./config";
import type { RealtimeHub } from "./events";
import { publishMessage } from "./inbox";
import {
  type AppContext,
  type AppEnv,
  fail,
  rateLimit,
  type RateLimiter,
} from "./security";
import { type ConversationRow, type Store, id, nowIso } from "./store";
import { writable } from "./access";

// One row per huddle. A huddle lives in one LiveKit room instance (SID) from
// the first verified connection until that room has stayed empty for a
// moment; joining after that starts a new huddle, even in the same room
// instance. At most one huddle per conversation is live. Earlier versions
// only recorded the start: those huddles end where they began, so their
// length stays unknown (endedAt equals startedAt).
export const huddleSchema = `
  CREATE TABLE huddles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_sid TEXT NOT NULL,
    conversation_id TEXT REFERENCES conversations(id),
    message_id TEXT UNIQUE REFERENCES messages(id) ON DELETE SET NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT
  );
  INSERT INTO huddles(room_sid, conversation_id, message_id, started_at, ended_at)
    SELECT s.room_sid, m.conversation_id, s.message_id,
      COALESCE(m.created_at, ''), COALESCE(m.created_at, '')
    FROM huddle_starts s LEFT JOIN messages m ON m.id = s.message_id
    ORDER BY m.seq;
  DROP TABLE huddle_starts;
  CREATE INDEX huddles_room ON huddles(room_sid);
  CREATE UNIQUE INDEX huddles_live ON huddles(conversation_id) WHERE ended_at IS NULL;
  CREATE TABLE huddle_attendance (
    huddle_id INTEGER NOT NULL REFERENCES huddles(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id),
    joined_at TEXT,
    present INTEGER NOT NULL DEFAULT 0,
    declined_at TEXT,
    PRIMARY KEY (huddle_id, user_id)
  );
`;

interface HuddleRow {
  id: number;
  room_sid: string;
  message_id: string | null;
  conversation_id: string | null;
  started_at: string;
  ended_at: string | null;
}
interface AttendanceRow {
  user_id: string;
  joined_at: string | null;
  present: number;
  declined_at: string | null;
}
interface Observation {
  sid: string | null;
  // Connected or still connecting, in the order LiveKit saw them join.
  present: string[];
  // Media connectivity established: only these may announce a huddle.
  active: string[];
}

export const huddleRoom = (conversationId: string) =>
  `omnichat-${conversationId}`;

export function huddleState(
  store: Store,
  messageId: string,
): HuddleState | undefined {
  const row = store.db
    .query<HuddleRow, [string]>("SELECT * FROM huddles WHERE message_id=?")
    .get(messageId);
  if (!row) return;
  const people = store.db
    .query<AttendanceRow, [number]>(
      "SELECT user_id,joined_at,present,declined_at FROM huddle_attendance WHERE huddle_id=? ORDER BY joined_at IS NULL, joined_at, rowid",
    )
    .all(row.id);
  return {
    startedAt: row.started_at,
    endedAt: row.ended_at,
    participantIds: people.filter((p) => p.joined_at).map((p) => p.user_id),
    activeIds: row.ended_at
      ? []
      : people.filter((p) => p.present).map((p) => p.user_id),
    declinedIds: people
      .filter((p) => p.declined_at && !p.joined_at)
      .map((p) => p.user_id),
  };
}

// LiveKit is the source of truth for who is in a room. Omnichat asks its
// RoomService when a browser connects or leaves and sweeps live huddles, so
// a huddle closes even when the last browser crashes. No webhook is needed.
export class Huddles {
  // A room must stay empty this long before its huddle ends, so a reconnect
  // or a quick rejoin does not split one huddle into two notices.
  graceMs = 3_000;
  // LiveKit drops a participant who just left within a moment.
  leaveDelayMs = 750;
  private queues = new Map<string, Promise<unknown>>();
  // Huddle ID -> when its room was first seen empty.
  private emptySince = new Map<number, number>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private sweeper?: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(
    private config: Config,
    private store: Store,
    private hub: RealtimeHub,
  ) {
    if (!config.livekit) return;
    this.sweeper = setInterval(() => void this.sweep(), 15_000);
    this.sweeper.unref();
    // Settle huddles that were live when the server stopped.
    this.later(0, () => this.sweep());
  }

  close() {
    this.closed = true;
    if (this.sweeper) clearInterval(this.sweeper);
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  private later(ms: number, task: () => Promise<unknown>) {
    if (this.closed) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.closed) void task().catch(() => {});
    }, ms);
    timer.unref?.();
    this.timers.add(timer);
  }

  // Observations and their database changes run one at a time per room, so
  // an older LiveKit answer never overwrites a newer one.
  private serial<T>(conversationId: string, task: () => Promise<T>) {
    const previous = this.queues.get(conversationId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(task);
    const settled = next.catch(() => {});
    this.queues.set(conversationId, settled);
    void settled.then(() => {
      if (this.queues.get(conversationId) === settled)
        this.queues.delete(conversationId);
    });
    return next;
  }

  private async observe(conversationId: string): Promise<Observation> {
    const livekit = this.config.livekit;
    if (!livekit) throw new Error("Calls are not configured");
    const client = new RoomServiceClient(
      livekit.internalUrl || livekit.url.replace(/^ws/, "http"),
      livekit.apiKey,
      livekit.apiSecret,
      { requestTimeout: 4 },
    );
    const name = huddleRoom(conversationId);
    const room = (await client.listRooms([name])).find((r) => r.name === name);
    if (!room?.sid) return { sid: null, present: [], active: [] };
    let participants;
    try {
      participants = await client.listParticipants(name);
    } catch (error) {
      // The room closed between the two calls.
      if ((await client.listRooms([name])).some((r) => r.sid === room.sid))
        throw error;
      return { sid: null, present: [], active: [] };
    }
    const connected = participants
      .filter((p) => p.state !== ParticipantInfo_State.DISCONNECTED)
      .sort((a, b) => Number(a.joinedAtMs - b.joinedAtMs));
    return {
      sid: room.sid,
      present: [...new Set(connected.map((p) => p.identity))],
      active: connected
        .filter((p) => p.state === ParticipantInfo_State.ACTIVE)
        .map((p) => p.identity),
    };
  }

  /** Check a room soon after a browser says it left. */
  left(conversationId: string) {
    if (this.config.livekit)
      this.later(this.leaveDelayMs, () => this.check(conversationId));
  }

  async sweep() {
    const rooms = this.store.db
      .query<{ conversation_id: string }, []>(
        "SELECT DISTINCT conversation_id FROM huddles WHERE ended_at IS NULL AND conversation_id IS NOT NULL",
      )
      .all();
    await Promise.allSettled(
      rooms.map(({ conversation_id }) => this.check(conversation_id)),
    );
  }

  /** Reconcile a conversation's huddle with LiveKit; never starts one. */
  check(conversationId: string) {
    return this.serial(conversationId, async () => {
      const seen = await this.observe(conversationId);
      this.reconcile(conversationId, seen);
    });
  }

  /**
   * Called after a browser connects. Issuing a token does not mean someone
   * joined: only a participant LiveKit reports as active starts a huddle.
   * Concurrent joins and reconnects share the live huddle and its notice.
   * Returns the notice, unless it was deleted.
   */
  connected(conversation: ConversationRow, userId: string) {
    return this.serial(conversation.id, async () => {
      const seen = await this.observe(conversation.id).catch(() =>
        fail(503, "Unable to verify the huddle with LiveKit"),
      );
      if (!seen.sid || !seen.active.includes(userId))
        return fail(409, "Huddle is not connected yet");
      const messageId = this.reconcile(conversation.id, seen, true);
      const row = messageId ? this.store.getMessage(messageId) : null;
      return row ? this.store.message(row) : null;
    });
  }

  private eligible(conversationId: string, userId: string) {
    return (
      this.store.isMember(conversationId, userId) &&
      !this.store.getUser(userId)?.disabled
    );
  }

  // Returns the message ID of the live huddle in the observed room, if any.
  private reconcile(
    conversationId: string,
    seen: Observation,
    announce = false,
  ): string | null {
    const { db } = this.store;
    const now = Date.now();
    const updated = new Set<string>();
    let created: string | null = null;
    const end = (row: HuddleRow, at: number) => {
      db.query("UPDATE huddles SET ended_at=? WHERE id=?").run(
        new Date(at).toISOString(),
        row.id,
      );
      db.query("UPDATE huddle_attendance SET present=0 WHERE huddle_id=?").run(
        row.id,
      );
      this.emptySince.delete(row.id);
      if (row.message_id) updated.add(row.message_id);
    };
    const result = db.transaction(() => {
      let live = db
        .query<HuddleRow, [string]>(
          "SELECT * FROM huddles WHERE conversation_id=? AND ended_at IS NULL",
        )
        .get(conversationId);
      // LiveKit closed (or replaced) the room this huddle was in.
      if (live && live.room_sid !== seen.sid) {
        end(live, this.emptySince.get(live.id) ?? now);
        live = null;
      }
      if (!seen.sid) return null;
      const present = seen.present.filter((identity) =>
        this.store.getUser(identity),
      );
      if (!live) {
        // Only a verified connection starts a huddle, never a check.
        const starter = seen.active.find((identity) =>
          this.eligible(conversationId, identity),
        );
        if (!announce || !starter || !present.length) return null;
        const messageId = id();
        const startedAt = nowIso();
        db.query(
          "INSERT INTO messages(id,conversation_id,author_id,markdown,created_at) VALUES(?,?,?,'Started a huddle',?)",
        ).run(messageId, conversationId, starter, startedAt);
        live = db
          .query<HuddleRow, [string, string, string, string]>(
            "INSERT INTO huddles(room_sid,message_id,conversation_id,started_at) VALUES(?,?,?,?) RETURNING *",
          )
          .get(seen.sid, messageId, conversationId, startedAt)!;
        created = messageId;
      }
      const huddle = live;
      if (present.length) {
        this.emptySince.delete(huddle.id);
        const joinedAt = nowIso();
        let changes = 0;
        for (const userId of present)
          changes += db
            .query(
              `INSERT INTO huddle_attendance(huddle_id,user_id,joined_at,present) VALUES(?,?,?,1)
               ON CONFLICT(huddle_id,user_id) DO UPDATE SET present=1, joined_at=COALESCE(joined_at,excluded.joined_at)
               WHERE present=0 OR joined_at IS NULL`,
            )
            .run(huddle.id, userId, joinedAt).changes;
        changes += db
          .query(
            "UPDATE huddle_attendance SET present=0 WHERE huddle_id=? AND present=1 AND user_id NOT IN (SELECT value FROM json_each(?))",
          )
          .run(huddle.id, JSON.stringify(present)).changes;
        if (changes && huddle.message_id) updated.add(huddle.message_id);
        return huddle.message_id;
      }
      // Everyone left. Wait out the grace period before ending the huddle.
      const since = this.emptySince.get(huddle.id);
      if (since === undefined) {
        this.emptySince.set(huddle.id, now);
        this.later(this.graceMs, () => this.check(conversationId));
      } else if (now - since >= this.graceMs) end(huddle, since);
      return huddle.message_id;
    })();
    if (created) {
      updated.delete(created);
      publishMessage(
        this.store,
        this.hub,
        this.store.message(this.store.getMessage(created)!),
      );
    }
    for (const messageId of updated) {
      const message = this.store.getMessage(messageId);
      if (message)
        this.hub.emit(
          { type: "message.updated", message: this.store.message(message) },
          conversationId,
        );
    }
    return result;
  }

  /** Record that someone chose not to answer a live huddle. */
  decline(messageId: string, userId: string) {
    const { db } = this.store;
    const row = db
      .query<HuddleRow, [string]>("SELECT * FROM huddles WHERE message_id=?")
      .get(messageId);
    if (!row) return false;
    if (row.ended_at) return true;
    const { changes } = db
      .query(
        `INSERT INTO huddle_attendance(huddle_id,user_id,declined_at) VALUES(?,?,?)
         ON CONFLICT(huddle_id,user_id) DO UPDATE SET declined_at=excluded.declined_at
         WHERE declined_at IS NULL AND joined_at IS NULL`,
      )
      .run(row.id, userId, nowIso());
    const message = this.store.getMessage(messageId);
    if (changes && message)
      this.hub.emit(
        { type: "message.updated", message: this.store.message(message) },
        message.conversation_id,
      );
    return true;
  }
}

export function registerHuddles(
  app: Hono<AppEnv>,
  config: Config,
  store: Store,
  huddles: Huddles,
  limiter: RateLimiter,
) {
  function member(c: AppContext, conversationId: string): ConversationRow {
    const conversation = store.getConversation(conversationId);
    const current = store.getUser(c.get("user").id);
    if (!conversation || !store.isMember(conversationId, c.get("user").id))
      return fail(404, "Conversation not found");
    if (!current || current.disabled)
      return fail(401, "Authentication required");
    return conversation;
  }
  app.post("/api/conversations/:id/call", async (c) => {
    const conversation = member(c, c.req.param("id"));
    if (!config.livekit) return fail(503, "Calls are not configured");
    // No new huddles in an archived channel.
    writable(conversation);
    rateLimit(c, limiter, `calls:${c.get("user").id}`, 20, 60_000);
    const room = huddleRoom(conversation.id);
    const token = new AccessToken(
      config.livekit.apiKey,
      config.livekit.apiSecret,
      { identity: c.get("user").id, name: c.get("user").name, ttl: 300 },
    );
    // The huddle chat is saved in Omnichat, so browsers need no data channel.
    token.addGrant({
      roomJoin: true,
      room,
      canPublish: true,
      canSubscribe: true,
      canPublishData: false,
      canUpdateOwnMetadata: false,
    });
    const jwt = await token.toJwt();
    member(c, conversation.id);
    return c.json({ token: jwt, url: config.livekit.url, room });
  });
  app.post("/api/conversations/:id/call/connected", async (c) => {
    const conversation = member(c, c.req.param("id"));
    if (!config.livekit) return fail(503, "Calls are not configured");
    writable(conversation);
    rateLimit(c, limiter, `connected:${c.get("user").id}`, 60, 60_000);
    const message = await huddles.connected(conversation, c.get("user").id);
    member(c, conversation.id);
    return c.json({ ok: true, message });
  });
  app.post("/api/conversations/:id/call/left", (c) => {
    const conversation = member(c, c.req.param("id"));
    if (!config.livekit) return fail(503, "Calls are not configured");
    rateLimit(c, limiter, `left:${c.get("user").id}`, 60, 60_000);
    huddles.left(conversation.id);
    return c.json({ ok: true });
  });
  app.post("/api/messages/:id/huddle/decline", (c) => {
    rateLimit(c, limiter, `decline:${c.get("user").id}`, 60, 60_000);
    const message = store.getMessage(c.req.param("id"));
    if (!message) return fail(404, "Huddle not found");
    member(c, message.conversation_id);
    if (!huddles.decline(message.id, c.get("user").id))
      return fail(404, "Huddle not found");
    return c.json({ message: store.message(store.getMessage(message.id)!) });
  });
}
