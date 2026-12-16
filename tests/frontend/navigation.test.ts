import { expect, test } from "bun:test";
import { createElement } from "react";
import { MemoryRouter } from "react-router";
import { renderToStaticMarkup } from "react-dom/server";
import Navigation, {
  DirectAvatar,
  displayName,
  isSelfDm,
} from "../../frontend/Navigation";
import CreateConversation from "../../frontend/CreateConversation";
import type { Conversation, User, Workspace } from "../../shared/types";

const createdAt = new Date(0).toISOString();
const alex: User = {
  id: "alex",
  email: "alex@example.test",
  name: "Alex",
  role: "admin",
  portrait: null,
  disabled: false,
  createdAt,
  workspaces: { workspace: "owner" },
};
const jamie: User = {
  id: "jamie",
  email: "jamie@example.test",
  name: "Jamie Chen",
  role: "member",
  portrait: 2,
  disabled: false,
  createdAt,
  workspaces: { workspace: "member" },
};
const conversation = (overrides: Partial<Conversation> = {}): Conversation => ({
  id: "11111111-1111-4111-8111-111111111111",
  kind: "dm",
  name: "",
  description: "",
  private: true,
  memberIds: [alex.id],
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
const workspace: Workspace = {
  id: "workspace",
  name: "Omnichat",
  description: "",
  primaryOwnerId: "alex",
  joinMode: "invite",
  channelCreation: "members",
  channelArchiving: "members",
  defaultForNewAccounts: true,
  memberCount: 2,
  role: "owner",
  createdAt,
};

test("self-DMs format their name, avatar initials, portrait and presence for the current user", () => {
  const selfDm = conversation();
  const pairDm = conversation({ memberIds: [alex.id, jamie.id] });
  const people = new Map([
    [alex.id, alex],
    [jamie.id, jamie],
  ]);

  expect(isSelfDm(selfDm, alex.id)).toBe(true);
  expect(isSelfDm(pairDm, alex.id)).toBe(false);
  expect(displayName(selfDm, people, alex.id)).toBe("Alex (you)");
  expect(displayName(selfDm, new Map(), alex.id)).toBe("Just you");
  expect(displayName(pairDm, people, alex.id)).toBe("Jamie Chen");

  const initialsAvatar = renderToStaticMarkup(
    createElement(DirectAvatar, {
      conversation: selfDm,
      people,
      self: alex.id,
      size: 26,
    }),
  );
  expect(initialsAvatar).toContain(">A<");
  expect(initialsAvatar).not.toContain("A(");

  const portraitPeople = new Map([[alex.id, { ...alex, portrait: 4 }]]);
  const portraitAvatar = renderToStaticMarkup(
    createElement(DirectAvatar, {
      conversation: selfDm,
      people: portraitPeople,
      self: alex.id,
      size: 26,
    }),
  );
  expect(portraitAvatar).toContain("/avatars/portrait-4.svg");

  const navMarkup = renderToStaticMarkup(
    createElement(
      MemoryRouter,
      {},
      createElement(Navigation, {
        mobile: false,
        open: true,
        onOpen: () => {},
        onClose: () => {},
        workspace,
        workspaces: [workspace],
        joinable: [],
        user: alex,
        connected: true,
        online: new Set([alex.id]),
        typing: new Map(),
        paused: false,
        people,
        conversations: [selfDm],
        allConversations: [selfDm],
        selectedId: selfDm.id,
        onSelect: () => {},
        onDialog: () => {},
        onWorkspace: () => {},
        onJoinWorkspace: async () => {},
        onLeaveWorkspace: async () => {},
      }),
    ),
  );
  expect(navMarkup).toContain("Alex (you)");
  expect(navMarkup).toContain('class="online"');
});

test("DM creation picker lists yourself first while private channel picker excludes yourself", () => {
  const dmMarkup = renderToStaticMarkup(
    createElement(CreateConversation, {
      kind: "dm",
      users: [jamie, alex],
      user: alex,
      workspace,
      onClose: () => {},
      onCreated: async () => {},
    }),
  );
  expect(dmMarkup).toContain("Alex (you)");
  expect(dmMarkup.indexOf("Alex (you)")).toBeLessThan(
    dmMarkup.indexOf("Jamie Chen"),
  );

  const channelMarkup = renderToStaticMarkup(
    createElement(CreateConversation, {
      kind: "channel",
      users: [jamie, alex],
      user: alex,
      workspace,
      onClose: () => {},
      onCreated: async () => {},
    }),
  );
  expect(channelMarkup).not.toContain("Alex (you)");
});
