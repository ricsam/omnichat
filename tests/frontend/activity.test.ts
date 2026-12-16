import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { MemoryRouter } from "react-router";
import { renderToStaticMarkup } from "react-dom/server";
import Navigation from "../../frontend/Navigation";
import {
  TYPING_TTL_MS,
  applyTypingEvent,
  conversationTypingLabel,
  dmTypingLabel,
  pruneExpiredTyping,
} from "../../frontend/useActivity";
import type { Conversation, Message, User } from "../../shared/types";

const createdAt = new Date(0).toISOString();
const person = (id: string, name: string): User => ({
  id,
  email: `${id}@example.test`,
  name,
  role: "member",
  disabled: false,
  createdAt,
});

const alex = person("alex", "Alex Morgan");
const frankie = person("frankie", "Frankie Rivers");
const jamie = person("jamie", "Jamie Chen");
const sam = person("sam", "Sam Lee");
const people = new Map([alex, frankie, jamie, sam].map((u) => [u.id, u]));

const room = (overrides: Partial<Conversation>): Conversation => ({
  id: "room-1",
  kind: "channel",
  name: "general",
  description: "",
  private: false,
  memberIds: [alex.id, frankie.id],
  joined: true,
  unreadCount: 0,
  mentionCount: 0,
  muted: false,
  workspaceId: "workspace",
  topic: "",
  managerIds: [],
  archived: false,
  archivedAt: null,
  defaultChannel: false,
  posting: "everyone",
  createdBy: null,
  createdAt,
  ...overrides,
});

const message = (conversationId: string, author: User): Message => ({
  id: "msg-1",
  conversationId,
  author,
  markdown: "Hello",
  attachments: [],
  reactions: [],
  mentionIds: [],
  pinned: false,
  replyCount: 0,
  createdAt,
  editedAt: null,
});

describe("typing activity state", () => {
  test("tracks typing per conversation, ignores self, and clears on stop, message, offline or reconnect", () => {
    let state = new Map<string, number>();
    state = applyTypingEvent(
      state,
      { type: "typing", conversationId: "dm-1", userId: alex.id, typing: true },
      alex.id,
      1000,
    );
    expect(state.size).toBe(0);

    state = applyTypingEvent(
      state,
      {
        type: "typing",
        conversationId: "dm-1",
        userId: frankie.id,
        typing: true,
      },
      alex.id,
      1000,
    );
    state = applyTypingEvent(
      state,
      {
        type: "typing",
        conversationId: "dm-2",
        userId: frankie.id,
        typing: true,
      },
      alex.id,
      1500,
    );
    state = applyTypingEvent(
      state,
      {
        type: "typing",
        conversationId: "dm-2",
        userId: jamie.id,
        typing: true,
      },
      alex.id,
      2000,
    );
    expect(state.get("dm-1:frankie")).toBe(1000 + TYPING_TTL_MS);
    expect(state.get("dm-2:frankie")).toBe(1500 + TYPING_TTL_MS);
    expect(state.get("dm-2:jamie")).toBe(2000 + TYPING_TTL_MS);

    // Sending a message clears only that user's typing in that conversation.
    state = applyTypingEvent(
      state,
      { type: "message.created", message: message("dm-1", frankie) },
      alex.id,
      2500,
    );
    expect(state.has("dm-1:frankie")).toBe(false);
    expect(state.has("dm-2:frankie")).toBe(true);

    // Going offline clears all remaining typing entries for that user.
    state = applyTypingEvent(
      state,
      { type: "presence.changed", userId: frankie.id, online: false },
      alex.id,
      3000,
    );
    expect(state.has("dm-2:frankie")).toBe(false);
    expect(state.has("dm-2:jamie")).toBe(true);

    // Expiry removes stale entries only once their TTL has elapsed.
    expect(pruneExpiredTyping(state, 2000 + TYPING_TTL_MS - 1)).toBe(state);
    expect(pruneExpiredTyping(state, 2000 + TYPING_TTL_MS).size).toBe(0);

    // Reconnect resets any in-flight typing state.
    state = applyTypingEvent(state, { type: "ready" }, alex.id, 4000);
    expect(state.size).toBe(0);
  });

  test("formats typing labels for 1:1 DMs, group DMs and ignores channels for sidebar DMs", () => {
    const channel = room({ id: "ch-1", kind: "channel", name: "general" });
    const direct = room({
      id: "dm-1",
      kind: "dm",
      name: "",
      private: true,
      memberIds: [alex.id, frankie.id],
    });
    const group = room({
      id: "dm-group",
      kind: "dm",
      name: "",
      private: true,
      memberIds: [alex.id, frankie.id, jamie.id, sam.id],
    });

    const typing = new Map<string, number>([
      ["ch-1:frankie", 9000],
      ["dm-1:frankie", 9000],
      ["dm-1:alex", 9000],
      ["dm-group:frankie", 9000],
      ["dm-group:jamie", 9000],
    ]);

    expect(dmTypingLabel(typing, channel, people, alex.id)).toBe("");
    expect(conversationTypingLabel(typing, "ch-1", [alex, frankie])).toBe(
      "Frankie Rivers is typing…",
    );
    expect(dmTypingLabel(typing, direct, people, alex.id)).toBe(
      "Frankie Rivers is typing…",
    );
    expect(dmTypingLabel(typing, group, people, alex.id)).toBe(
      "Frankie Rivers and Jamie Chen are typing…",
    );

    typing.set("dm-group:sam", 9000);
    expect(dmTypingLabel(typing, group, people, alex.id)).toBe(
      "Frankie Rivers and 2 others are typing…",
    );

    const unknown = room({
      id: "dm-unknown",
      kind: "dm",
      name: "",
      private: true,
      memberIds: [alex.id, "ghost"],
    });
    typing.set("dm-unknown:ghost", 9000);
    expect(dmTypingLabel(typing, unknown, people, alex.id)).toBe(
      "Someone is typing…",
    );
  });
});

describe("sidebar DM typing indicator", () => {
  test("renders typing indicator only for DMs and preserves link names and unread descriptions", () => {
    const channel = room({ id: "ch-1", kind: "channel", name: "general" });
    const activeDm = room({
      id: "dm-1",
      kind: "dm",
      name: "",
      private: true,
      memberIds: [alex.id, frankie.id],
      unreadCount: 2,
      mentionCount: 1,
    });
    const idleDm = room({
      id: "dm-2",
      kind: "dm",
      name: "",
      private: true,
      memberIds: [alex.id, jamie.id],
    });
    const typing = new Map<string, number>([
      ["ch-1:frankie", 9000],
      ["dm-1:frankie", 9000],
    ]);

    const markup = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ["/channels/ch-1"] },
        createElement(Navigation, {
          mobile: false,
          open: true,
          onOpen: () => {},
          onClose: () => {},
          workspace: {
            id: "workspace",
            name: "Omnichat",
            description: "",
            primaryOwnerId: alex.id,
            joinMode: "invite",
            channelCreation: "members",
            channelArchiving: "members",
            defaultForNewAccounts: true,
            memberCount: 4,
            role: "owner",
            createdAt,
          },
          workspaces: [],
          joinable: [],
          user: alex,
          connected: true,
          online: new Set([frankie.id]),
          typing,
          paused: false,
          people,
          conversations: [channel, activeDm, idleDm],
          allConversations: [channel, activeDm, idleDm],
          selectedId: channel.id,
          onSelect: () => {},
          onDialog: () => {},
          onWorkspace: () => {},
          onJoinWorkspace: async () => {},
          onLeaveWorkspace: async () => {},
        }),
      ),
    );

    // Channel link does not get a sidebar typing indicator.
    const channelMatch = markup.match(
      /<a [^>]*aria-label="general"[\s\S]*?<\/a>/,
    );
    expect(channelMatch?.[0]).toBeDefined();
    expect(channelMatch?.[0]).not.toContain("nav-typing");

    // Active DM link keeps its exact accessible name, combines aria-description and shows the indicator.
    const dmMatch = markup.match(
      /<a [^>]*aria-label="Frankie Rivers"[\s\S]*?<\/a>/,
    );
    expect(dmMatch?.[0]).toBeDefined();
    expect(dmMatch?.[0]).toContain(
      'aria-description="2 unread, 1 mentions, Frankie Rivers is typing…"',
    );
    expect(dmMatch?.[0]).toContain('class="nav-typing"');
    expect(dmMatch?.[0]).toContain('role="img"');
    expect(dmMatch?.[0]).toContain('aria-label="Frankie Rivers is typing…"');
    expect(dmMatch?.[0]).toContain('class="unread-count">2</b>');

    // Idle DM link does not show a typing indicator.
    const idleMatch = markup.match(
      /<a [^>]*aria-label="Jamie Chen"[\s\S]*?<\/a>/,
    );
    expect(idleMatch?.[0]).toBeDefined();
    expect(idleMatch?.[0]).not.toContain("nav-typing");
  });
});
