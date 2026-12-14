import { useEffect } from "react";
import { matchRoutes, useLocation, useNavigate } from "react-router";
import type { Conversation, Message, User } from "../shared/types";

const globalViews = {
  home: "/",
  search: "/search",
  saved: "/saved",
  account: "/settings",
  keyboard: "/settings/keyboard",
  admin: "/admin/people",
  authentication: "/admin/authentication",
  channel: "/new/channel",
  dm: "/new/dm",
};
const scopedViews = {
  room: "",
  details: "/details",
  members: "/members",
  pins: "/pins",
  huddle: "/huddle",
  thread: "/threads/:target",
  message: "/messages/:target",
};
type Global = keyof typeof globalViews;
type Scoped = keyof typeof scopedViews;
export type View = Global | Scoped;
const routes = [
  ...Object.entries(globalViews).map(([view, path]) => ({
    path,
    view: view as Global,
  })),
  ...(["channels", "dm"] as const).flatMap((kind) =>
    Object.entries(scopedViews).map(([view, suffix]) => ({
      path: `/${kind}/:id${suffix}`,
      view: view as Scoped,
    })),
  ),
];
const validId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export const conversationUrl = (c: Pick<Conversation, "kind" | "id">) =>
  `/${c.kind === "channel" ? "channels" : "dm"}/${c.id}`;
// A thread-only reply is only shown in its thread, so its link opens the
// thread with the reply highlighted instead of the conversation history.
export const messagePath = (
  base: string,
  message: Pick<Message, "id" | "threadOnly" | "threadRootId">,
) =>
  message.threadOnly && message.threadRootId
    ? `${base}/threads/${message.threadRootId}?message=${message.id}`
    : `${base}/messages/${message.id}`;
export function parseView(path: string) {
  const match = matchRoutes(routes, path)?.[0];
  if (!match) return null;
  const { id, target } = match.params;
  if ((id && !validId.test(id)) || (target && !validId.test(target)))
    return null;
  return { view: match.route.view, id, target };
}

// URLs drive selection; history state only remembers the view behind a dialog.
// A pasted URL therefore needs no prior tab state, cached IDs or stored names.
export function useWorkspaceRoute(
  rooms: Conversation[],
  loaded: boolean,
  user: User,
  callsEnabled: boolean,
) {
  const location = useLocation();
  const navigate = useNavigate();
  const route = parseView(location.pathname);
  const view = route?.view;
  const fallback = rooms.find((c) => c.joined) ?? rooms[0];
  const room = route?.id
    ? rooms.find(
        (c) =>
          c.id === route.id &&
          location.pathname.toLowerCase().startsWith(conversationUrl(c)),
      )
    : (rooms.find((c) => c.id === location.state?.roomId) ?? fallback);
  const base = room ? conversationUrl(room) : "/";
  const unavailable =
    !view ||
    (route?.id && (!room || (view !== "room" && !room.joined))) ||
    ((view === "admin" || view === "authentication") &&
      user.role !== "admin") ||
    (view === "huddle" && !callsEnabled);
  const selection = unavailable ? undefined : room;
  useEffect(() => {
    if (loaded && view === "home" && fallback)
      void navigate(conversationUrl(fallback), { replace: true });
  }, [loaded, view, fallback?.id, navigate]);
  function open(
    next: Exclude<View, "home" | "room" | "message" | "thread">,
    replace = false,
  ) {
    const path =
      next in globalViews
        ? globalViews[next as Global]
        : base + scopedViews[next as Scoped];
    void navigate(path, {
      replace,
      state: replace
        ? location.state
        : { roomId: selection?.id, overlay: true },
    });
  }
  function close() {
    if (location.state?.overlay) void navigate(-1);
    else void navigate(base, { replace: true });
  }
  function setDetails(show: boolean) {
    if (show) open("details");
    else if (view === "details" && location.state?.overlay) close();
    else void navigate(base + "?details=off", { replace: view === "details" });
  }
  function select(c: Conversation, replace = false) {
    void navigate(conversationUrl(c), { replace });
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
    unavailable: loaded && !!unavailable,
    detailsHidden:
      new URLSearchParams(location.search).get("details") === "off",
    setDetails,
    open,
    close,
    select,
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
