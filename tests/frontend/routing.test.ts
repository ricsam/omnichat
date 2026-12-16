import { expect, test } from "bun:test";
import {
  conversationUrl,
  messagePath,
  parseView,
  workspaceUrl,
} from "../../frontend/routing";

test("workspace routes encode IDs rather than names, reject malformed or ambiguous paths", () => {
  const id = crypto.randomUUID();
  const target = crypto.randomUUID();
  for (const kind of ["channel", "dm"] as const) {
    const path = conversationUrl({ id, kind });
    expect(parseView(path)).toMatchObject({ view: "room", id });
    for (const view of ["pins", "members", "details", "huddle"])
      expect(parseView(`${path}/${view}`)).toMatchObject({ view, id });
    expect(parseView(`${path}/threads/${target}`)).toEqual({
      view: "thread",
      id,
      target,
    });
    expect(parseView(`${path}/messages/${target}`)).toEqual({
      view: "message",
      id,
      target,
    });
    for (const suffix of [
      "/threads/invalid",
      "/messages/..",
      "/foo",
      "/pins/nope",
    ])
      expect(parseView(path + suffix)).toBeNull();
  }
  expect(parseView("/search")?.view).toBe("search");
  expect(parseView("/settings/keyboard")?.view).toBe("keyboard");
  expect(parseView("/admin/authentication")?.view).toBe("authentication");
  expect(parseView("/channels/not-a-uuid")).toBeNull();
  expect(parseView("/dm/a%2Fb")).toBeNull();
});

test("channels have settings, direct messages don't", () => {
  const id = crypto.randomUUID();
  expect(parseView(`/channels/${id}/settings`)).toEqual({
    view: "settings",
    id,
  });
  expect(parseView(`/dm/${id}/settings`)).toBeNull();
});

test("workspace views live under /w/:id and keep their legacy paths", () => {
  const workspaceId = crypto.randomUUID();
  const views = {
    workspaceHome: "",
    search: "/search",
    saved: "/saved",
    channel: "/new/channel",
    dm: "/new/dm",
    browse: "/browse",
    adminMembers: "/admin/members",
    adminChannels: "/admin/channels",
    adminSettings: "/admin/settings",
  };
  for (const [name, suffix] of Object.entries(views)) {
    const view = name as keyof typeof views;
    const path = workspaceUrl(workspaceId, view);
    expect(path).toBe(`/w/${workspaceId}${suffix}`);
    expect(parseView(path)).toEqual({ view, workspaceId });
  }
  // Older links mean the current workspace.
  for (const view of ["search", "saved", "channel", "dm"] as const)
    expect(parseView(views[view])).toEqual({ view });
  expect(parseView("/w/not-a-uuid")).toBeNull();
  expect(parseView(`/w/${workspaceId}/admin/people`)).toBeNull();
  expect(parseView(`/w/${workspaceId}/channels/${workspaceId}`)).toBeNull();
});

test("global views: settings, creating a workspace and server administration", () => {
  expect(parseView("/")).toEqual({ view: "home" });
  expect(parseView("/settings")).toEqual({ view: "account" });
  expect(parseView("/new/workspace")).toEqual({ view: "newWorkspace" });
  expect(parseView("/admin/people")).toEqual({ view: "people" });
  expect(parseView("/admin/workspaces")).toEqual({ view: "workspaces" });
  expect(parseView("/admin/members")).toBeNull();
  expect(parseView("/browse")).toBeNull();
});

test("links to a thread-only reply open its thread, other links the conversation history", () => {
  const base = conversationUrl({ id: crypto.randomUUID(), kind: "channel" });
  const id = crypto.randomUUID();
  const threadRootId = crypto.randomUUID();
  const link = messagePath(base, { id, threadRootId, threadOnly: true });
  expect(link).toBe(`${base}/threads/${threadRootId}?message=${id}`);
  expect(parseView(new URL(link, "https://chat.test").pathname)).toEqual({
    view: "thread",
    id: base.split("/")[2],
    target: threadRootId,
  });
  expect(messagePath(base, { id, threadRootId })).toBe(
    `${base}/messages/${id}`,
  );
  expect(messagePath(base, { id })).toBe(`${base}/messages/${id}`);
});
