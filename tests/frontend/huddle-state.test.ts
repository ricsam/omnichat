import { describe, expect, test } from "bun:test";
import {
  RING_MS,
  callStatus,
  elapsed,
  huddleLength,
  nameList,
  ringsFor,
} from "../../frontend/huddle-state";
import type { Conversation, HuddleState, Message } from "../../shared/types";

const start = "2026-12-14T10:00:00.000Z";
const at = (ms: number) => new Date(Date.parse(start) + ms).toISOString();
const state = (overrides: Partial<HuddleState> = {}): HuddleState => ({
  startedAt: start,
  endedAt: null,
  participantIds: ["alex"],
  activeIds: ["alex"],
  declinedIds: [],
  ...overrides,
});
const names: Record<string, string> = {
  alex: "Alex Morgan",
  jamie: "Jamie Chen",
  sam: "Sam Lee",
  kim: "Kim Park",
};
const name = (id: string) => names[id] ?? "Former member";
const dm = (overrides: Partial<Conversation> = {}): Conversation => ({
  id: "dm",
  kind: "dm",
  workspaceId: "workspace",
  name: "",
  topic: "",
  description: "",
  private: true,
  memberIds: ["alex", "jamie"],
  managerIds: [],
  joined: true,
  unreadCount: 0,
  mentionCount: 0,
  muted: false,
  archived: false,
  archivedAt: null,
  defaultChannel: false,
  posting: "everyone",
  createdBy: null,
  createdAt: start,
  ...overrides,
});
const notice = (huddleState: HuddleState): Message => ({
  id: "notice",
  conversationId: "dm",
  author: {
    id: "alex",
    name: "Alex Morgan",
    email: "alex@example.test",
    role: "member",
    disabled: false,
    createdAt: start,
  },
  markdown: "Started a huddle",
  attachments: [],
  reactions: [],
  mentionIds: [],
  pinned: false,
  replyCount: 0,
  huddle: true,
  huddleState,
  createdAt: start,
  editedAt: null,
});

describe("huddle wording", () => {
  test("an ended huddle's length, unknown for huddles from before tracking", () => {
    expect(huddleLength(state())).toBeNull();
    expect(huddleLength(state({ endedAt: start }))).toBeNull();
    expect(huddleLength(state({ endedAt: at(20_000) }))).toBe(
      "less than a minute",
    );
    expect(huddleLength(state({ endedAt: at(12 * 60_000) }))).toBe("12 min");
    expect(huddleLength(state({ endedAt: at(60 * 60_000) }))).toBe("1 h");
    expect(huddleLength(state({ endedAt: at(95 * 60_000) }))).toBe(
      "1 h 35 min",
    );
  });
  test("a running clock that never goes below zero", () => {
    expect(elapsed(start, Date.parse(start) - 5_000)).toBe("0:00");
    expect(elapsed(start, Date.parse(at(65_000)))).toBe("1:05");
    expect(elapsed(start, Date.parse(at(3_725_000)))).toBe("1:02:05");
  });
  test("names, with the reader as you", () => {
    expect(nameList(["alex"], name, "jamie")).toBe("Alex Morgan");
    expect(nameList(["jamie"], name, "jamie")).toBe("You");
    expect(nameList(["alex", "jamie"], name, "jamie")).toBe(
      "Alex Morgan and you",
    );
    expect(nameList(["alex", "sam", "jamie"], name, "jamie")).toBe(
      "Alex Morgan, Sam Lee and you",
    );
    expect(nameList(["alex", "sam", "kim", "jamie"], name, "jamie")).toBe(
      "Alex Morgan, Sam Lee and 2 others",
    );
  });
});

describe("ringing", () => {
  test("only a live direct message huddle that the reader has not answered", () => {
    expect(ringsFor(notice(state()), dm(), "jamie")).toBe(true);
    // The caller, or someone who joined or declined, hears nothing.
    expect(ringsFor(notice(state()), dm(), "alex")).toBe(false);
    expect(
      ringsFor(
        notice(state({ participantIds: ["alex", "jamie"] })),
        dm(),
        "jamie",
      ),
    ).toBe(false);
    expect(
      ringsFor(notice(state({ declinedIds: ["jamie"] })), dm(), "jamie"),
    ).toBe(false);
    // Ended, muted, channel or unknown conversations only chime.
    expect(ringsFor(notice(state({ endedAt: at(5_000) })), dm(), "jamie")).toBe(
      false,
    );
    expect(ringsFor(notice(state()), dm({ muted: true }), "jamie")).toBe(false);
    expect(ringsFor(notice(state()), dm({ kind: "channel" }), "jamie")).toBe(
      false,
    );
    expect(ringsFor(notice(state()), undefined, "jamie")).toBe(false);
    expect(ringsFor(notice(state()), dm({ id: "other" }), "jamie")).toBe(false);
    expect(
      ringsFor(
        notice(state({ participantIds: [] })),
        dm({ memberIds: ["alex"] }),
        "alex",
      ),
    ).toBe(false);
  });
  test("what the caller sees until someone answers", () => {
    const now = Date.parse(start) + 5_000;
    expect(callStatus(state(), ["jamie"], name, now)).toBe(
      "Calling Jamie Chen…",
    );
    expect(callStatus(state(), ["jamie"], name, now + RING_MS)).toBe(
      "Jamie Chen didn't answer",
    );
    expect(
      callStatus(state({ declinedIds: ["jamie"] }), ["jamie"], name, now),
    ).toBe("Jamie Chen declined");
    expect(
      callStatus(state({ declinedIds: ["sam"] }), ["jamie", "sam"], name, now),
    ).toBe("Sam Lee declined. Calling Jamie Chen…");
    expect(
      callStatus(
        state({ activeIds: ["alex", "jamie"] }),
        ["jamie", "sam"],
        name,
        now,
      ),
    ).toBeNull();
    expect(
      callStatus(state({ endedAt: at(9_000) }), ["jamie"], name, now),
    ).toBeNull();
    expect(callStatus(undefined, ["jamie"], name, now)).toBeNull();
  });
});
