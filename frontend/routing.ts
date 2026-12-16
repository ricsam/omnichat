import { useEffect } from "react";
import { matchRoutes, useLocation, useNavigate } from "react-router";
import type { Conversation, Message, User, Workspace } from "../shared/types";
import {
  canBrowseChannels,
  canCreateChannel,
  canManageMembers,
} from "../shared/permissions";
import { homeRoom, workspaceActor } from "./workspaces";

// Views that belong to no workspace in particular.
const globalViews = {
  home: "/",
  account: "/settings",
  keyboard: "/settings/keyboard",
  newWorkspace: "/new/workspace",
  people: "/admin/people",
  workspaces: "/admin/workspaces",
  authentication: "/admin/authentication",
};
// Views of one workspace, under /w/:workspace.
const workspaceViews = {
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
// Paths from before workspaces, which mean the current workspace.
const legacyViews = ["search", "saved", "channel", "dm"] as const;
// Views of one conversation, under /channels/:id or /dm/:id.
const scopedViews = {
  room: "",
  details: "/details",
  members: "/members",
  pins: "/pins",
  huddle: "/huddle",
  thread: "/threads/:target",
  message: "/messages/:target",
  settings: "/settings",
};
type Global = keyof typeof globalViews;
type InWorkspace = keyof typeof workspaceViews;
type Scoped = keyof typeof scopedViews;
export type View = Global | InWorkspace | Scoped;
const serverViews: View[] = [
  "newWorkspace",
  "people",
  "workspaces",
  "authentication",
];
const workspaceAdminViews: View[] = [
  "adminMembers",
  "adminChannels",
  "adminSettings",
];
// Without history access, a conversation only offers these views.
const previewViews: View[] = ["room", "members", "settings"];
const routes: { path: string; view: View }[] = [
  ...Object.entries(globalViews).map(([view, path]) => ({
    path,
    view: view as Global,
  })),
  ...legacyViews.map((view) => ({ path: workspaceViews[view], view })),
  ...Object.entries(workspaceViews).map(([view, suffix]) => ({
    path: `/w/:workspace${suffix}`,
    view: view as InWorkspace,
  })),
  ...(["channels", "dm"] as const).flatMap((kind) =>
    Object.entries(scopedViews)
      // Direct messages have no settings.
      .filter(([view]) => kind === "channels" || view !== "settings")
      .map(([view, suffix]) => ({
        path: `/${kind}/:id${suffix}`,
        view: view as Scoped,
      })),
  ),
];
const validId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export const conversationUrl = (c: Pick<Conversation, "kind" | "id">) =>
  `/${c.kind === "channel" ? "channels" : "dm"}/${c.id}`;
export const workspaceUrl = (id: string, view: InWorkspace = "workspaceHome") =>
  `/w/${id}${workspaceViews[view]}`;
// A thread-only reply is only shown in its thread, so its link opens the
// thread with the reply highlighted instead of the conversation history.
export const messagePath = (
  base: string,
  message: Pick<Message, "id" | "threadOnly" | "threadRootId">,
) =>
  message.threadOnly && message.threadRootId
    ? `${base}/threads/${message.threadRootId}?message=${message.id}`
    : `${base}/messages/${message.id}`;
export interface ParsedView {
  view: View;
  id?: string;
  target?: string;
  workspaceId?: string;
}
export function parseView(path: string): ParsedView | null {
  const match = matchRoutes(routes, path)?.[0];
  if (!match) return null;
  const { id, target, workspace } = match.params;
  if ([id, target, workspace].some((value) => value && !validId.test(value)))
    return null;
  return { view: match.route.view, id, target, workspaceId: workspace };
}

// What history state remembers behind a dialog: where it was opened from.
interface RouteState {
  roomId?: string;
  workspaceId?: string;
  overlay?: boolean;
  // The members dialog opens with its Add people form.
  addPeople?: boolean;
}

// URLs drive selection; history state only remembers the view behind a dialog.
// A pasted URL therefore needs no prior tab state, cached IDs or stored names.
export function useWorkspaceRoute({
  rooms,
  workspaces,
  loaded,
  user,
  callsEnabled,
  remembered,
}: {
  rooms: Conversation[];
  // The workspaces the signed-in person belongs to.
  workspaces: Workspace[];
  loaded: boolean;
  user: User;
  callsEnabled: boolean;
  // The workspace this account last used in this browser.
  remembered: string;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const state = (location.state ?? {}) as RouteState;
  const route = parseView(location.pathname);
  const view = route?.view;
  const mine = (id?: string) => workspaces.find((w) => w.id === id);
  const named = route?.id
    ? rooms.find(
        (c) =>
          c.id === route.id &&
          location.pathname.toLowerCase().startsWith(conversationUrl(c)),
      )
    : undefined;
  const behind = route?.id
    ? undefined
    : rooms.find((c) => c.id === state.roomId);
  // A conversation's workspace, or the one a workspace path names. Other
  // views use the workspace they were opened from, else the last one used.
  const scoped = Boolean(route?.id || route?.workspaceId);
  const requested = mine(route?.id ? named?.workspaceId : route?.workspaceId);
  const fallback =
    mine(behind?.workspaceId) ??
    mine(state.workspaceId) ??
    mine(remembered) ??
    workspaces[0];
  const current = scoped ? requested : fallback;
  // The sidebar keeps showing a workspace while a link is unavailable.
  const workspace = current ?? fallback;
  const room = route?.id
    ? named
    : behind && behind.workspaceId === current?.id
      ? behind
      : current && homeRoom(rooms, current.id);
  const base = room
    ? conversationUrl(room)
    : workspace
      ? workspaceUrl(workspace.id)
      : "/";
  const actor = workspaceActor(user, current);
  const unavailable =
    !view ||
    (scoped && !current) ||
    (route?.id && (!room || (!previewViews.includes(view) && !room.joined))) ||
    (serverViews.includes(view) && user.role !== "admin") ||
    (workspaceAdminViews.includes(view) && !canManageMembers(actor)) ||
    ((view === "search" ||
      view === "saved" ||
      view === "dm" ||
      view === "browse") &&
      !current) ||
    (view === "browse" && !canBrowseChannels(actor)) ||
    (view === "channel" && !(current && canCreateChannel(actor, current))) ||
    (view === "huddle" && !callsEnabled);
  const selection = unavailable ? undefined : room;
  // The home of the app and of each workspace opens a conversation.
  const home =
    loaded && !unavailable && (view === "home" || view === "workspaceHome");
  const homeTarget = room
    ? conversationUrl(room)
    : view === "home" && current
      ? workspaceUrl(current.id)
      : undefined;
  useEffect(() => {
    if (home && homeTarget) void navigate(homeTarget, { replace: true });
  }, [home, homeTarget, navigate]);
  function open(
    next: Exclude<
      View,
      "home" | "workspaceHome" | "room" | "message" | "thread"
    >,
    replace = false,
    extra: Pick<RouteState, "addPeople"> = {},
  ) {
    const path =
      next in globalViews
        ? globalViews[next as Global]
        : next in workspaceViews
          ? workspace
            ? workspaceUrl(workspace.id, next as InWorkspace)
            : "/"
          : base + scopedViews[next as Scoped];
    void navigate(path, {
      replace,
      state: replace
        ? location.state
        : {
            roomId: selection?.id,
            workspaceId: workspace?.id,
            overlay: true,
            ...extra,
          },
    });
  }
  function close() {
    if (state.overlay) void navigate(-1);
    else void navigate(base, { replace: true });
  }
  function setDetails(show: boolean) {
    if (show) open("details");
    else if (view === "details" && state.overlay) close();
    else void navigate(base + "?details=off", { replace: view === "details" });
  }
  function select(c: Conversation, replace = false) {
    void navigate(conversationUrl(c), { replace });
  }
  // A workspace opens at its first conversation.
  function openWorkspace(id: string) {
    void navigate(workspaceUrl(id));
  }
  // Leave a view that no longer exists, such as a deleted channel's.
  function leave() {
    void navigate(workspace ? workspaceUrl(workspace.id) : "/", {
      replace: true,
    });
  }
  // After leaving or deleting a workspace: the next one opens.
  function goHome() {
    void navigate("/", { replace: true });
  }
  function openThread(id: string, replace = false) {
    void navigate(`${base}/threads/${id}`, {
      replace,
      state: replace ? location.state : { roomId: room?.id, overlay: true },
    });
  }
  function openMessage(
    message: Pick<
      Message,
      "conversationId" | "id" | "threadOnly" | "threadRootId"
    >,
  ) {
    const target = rooms.find(
      (c) => c.id === message.conversationId && c.joined,
    );
    if (target) void navigate(messagePath(conversationUrl(target), message));
  }
  // Answering a huddle opens it in its conversation; leaving stays there.
  function openHuddle(c: Conversation) {
    void navigate(`${conversationUrl(c)}${scopedViews.huddle}`);
  }
  const active = loaded && !unavailable ? view : undefined;
  const highlight = new URLSearchParams(location.search).get("message");
  return {
    selection,
    view: active,
    // The workspace in view: the selected conversation's, the one a
    // workspace path names, or the one a global view was opened from.
    workspace,
    unavailable: loaded && !!unavailable,
    detailsHidden:
      new URLSearchParams(location.search).get("details") === "off",
    addPeople: active === "members" && !!state.addPeople,
    setDetails,
    open,
    close,
    select,
    openWorkspace,
    leave,
    goHome,
    openThread,
    openMessage,
    openHuddle,
    threadId: active === "thread" ? route?.target : undefined,
    // The reply to highlight in an open thread.
    threadMessageId:
      active === "thread" && highlight && validId.test(highlight)
        ? highlight
        : undefined,
    messageId: active === "message" ? route?.target : undefined,
  };
}
