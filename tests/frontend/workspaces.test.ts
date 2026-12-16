import { expect, test } from "bun:test";
import type { Conversation, User } from "../../shared/types";
import {
  abilitiesFor,
  browseChannels,
  homeRoom,
  sidebarConversations,
  workspaceActivity,
  workspaceActor,
  workspaceMembers,
} from "../../frontend/workspaces";

const here = crypto.randomUUID();
const there = crypto.randomUUID();
let next = 0;
function room(fields: Partial<Conversation> = {}): Conversation {
  next++;
  return {
    id: `room-${next}`,
    kind: "channel",
    workspaceId: here,
    name: `room-${next}`,
    topic: "",
    description: "",
    private: false,
    memberIds: ["me"],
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
    createdAt: new Date(0).toISOString(),
    ...fields,
  };
}

test("the actor is the signed-in person in the current workspace", () => {
  const user = { id: "me", role: "member" as const };
  expect(workspaceActor(user)).toEqual({
    id: "me",
    serverAdmin: false,
    role: null,
    primaryOwner: false,
  });
  expect(
    workspaceActor(
      { ...user, role: "admin" },
      { role: "owner", primaryOwnerId: "me" },
    ),
  ).toEqual({ id: "me", serverAdmin: true, role: "owner", primaryOwner: true });
  expect(
    workspaceActor(user, { role: "owner", primaryOwnerId: "someone" })
      .primaryOwner,
  ).toBe(false);
});

test("abilities follow membership, channel managers and archiving", () => {
  const member = workspaceActor(
    { id: "me", role: "member" },
    { role: "member", primaryOwnerId: "owner" },
  );
  const general = room();
  expect(abilitiesFor(member, general)).toMatchObject({
    post: true,
    rename: false,
    leave: true,
    archive: true,
    delete: false,
  });
  const managed = room({ managerIds: ["me"], posting: "managers" });
  expect(abilitiesFor(member, managed)).toMatchObject({
    post: true,
    rename: true,
    setManagers: true,
  });
  expect(abilitiesFor(member, { ...managed, managerIds: [] })).toMatchObject({
    post: false,
    reply: true,
  });
  expect(
    abilitiesFor(member, general, { channelArchiving: "admins" }).archive,
  ).toBe(false);
  const archived = room({ archived: true, archivedAt: general.createdAt });
  expect(abilitiesFor(member, archived)).toMatchObject({
    post: false,
    reply: false,
    unarchive: true,
    editDetails: false,
  });
});

test("a workspace's badge counts mentions everywhere and unread messages only where unmuted", () => {
  const rooms = [
    room({ unreadCount: 2, muted: true }),
    room({ unreadCount: 1, mentionCount: 1, muted: true }),
    room({ workspaceId: there, unreadCount: 4 }),
    room({ archived: true, unreadCount: 3, mentionCount: 2 }),
    room({ joined: false, unreadCount: 5, mentionCount: 5 }),
  ];
  expect(workspaceActivity(rooms, here)).toEqual({
    mentions: 1,
    unread: false,
  });
  expect(workspaceActivity(rooms, there)).toEqual({
    mentions: 0,
    unread: true,
  });
  expect(workspaceActivity([...rooms, room({ unreadCount: 1 })], here)).toEqual(
    { mentions: 1, unread: true },
  );
});

test("a workspace opens at its first joined room, else a public preview", () => {
  const preview = room({ joined: false, memberIds: [] });
  const secret = room({ joined: false, private: true });
  const archived = room({ archived: true });
  const elsewhere = room({ workspaceId: there });
  expect(homeRoom([archived, secret, preview, elsewhere], here)).toBe(preview);
  const dm = room({ kind: "dm", private: true });
  expect(homeRoom([archived, preview, dm], here)).toBe(dm);
  expect(homeRoom([archived, secret], here)).toBeUndefined();
  expect(homeRoom([elsewhere], there)).toBe(elsewhere);
});

test("the sidebar lists the joined rooms of one workspace and the open one", () => {
  const joined = room();
  const preview = room({ joined: false });
  const archived = room({ archived: true });
  const dm = room({ kind: "dm" });
  const elsewhere = room({ workspaceId: there });
  const all = [joined, preview, archived, dm, elsewhere];
  expect(sidebarConversations(all, here, null)).toEqual([joined, dm]);
  expect(sidebarConversations(all, here, preview.id)).toEqual([
    joined,
    preview,
    dm,
  ]);
  expect(sidebarConversations(all, here, archived.id)).toEqual([
    joined,
    archived,
    dm,
  ]);
  expect(sidebarConversations(all, there, joined.id)).toEqual([elsewhere]);
});

test("the channel browser searches names, topics and descriptions of one workspace", () => {
  const design = room({ name: "design", topic: "Café sketches" });
  const archive = room({
    name: "old-launch",
    archived: true,
    description: "Launch planning",
  });
  const launch = room({ name: "launch", joined: false });
  const dm = room({ kind: "dm", name: "" });
  const elsewhere = room({ workspaceId: there, name: "design" });
  const all = [launch, design, archive, dm, elsewhere];
  expect(browseChannels(all, here, "", false)).toEqual([design, launch]);
  expect(browseChannels(all, here, "", true)).toEqual([
    design,
    launch,
    archive,
  ]);
  expect(browseChannels(all, here, "LAUNCH", true)).toEqual([launch, archive]);
  expect(browseChannels(all, here, "cafe", false)).toEqual([design]);
  expect(browseChannels(all, here, "launch planning", false)).toEqual([]);
  expect(browseChannels(all, there, "", false)).toEqual([elsewhere]);
});

test("workspace members are the people the directory lists with a role there", () => {
  const person = (id: string, workspaces?: User["workspaces"]) => ({
    id,
    workspaces,
  });
  const people = [
    person("a", { [here]: "owner" }),
    person("b", { [there]: "member" }),
    person("c", { [here]: "guest", [there]: "admin" }),
    person("d"),
  ];
  expect(workspaceMembers(people, here).map((p) => p.id)).toEqual(["a", "c"]);
  expect(workspaceMembers(people, there).map((p) => p.id)).toEqual(["b", "c"]);
});
