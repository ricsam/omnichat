import {
  lazy,
  Suspense,
  useState,
  useEffect,
  useEffectEvent,
  useRef,
  useCallback,
  useMemo,
} from "react";
import {
  Archive,
  Building2,
  Hash,
  LockKeyhole,
  Megaphone,
  MessageCircle,
  Plus,
  Users,
  X,
} from "lucide-react";
import type {
  Conversation,
  Message,
  PublicConfig,
  RealtimeEvent,
  User,
  Workspace,
} from "../shared/types";
import {
  canBrowseChannels,
  canCreateChannel,
  isWorkspaceAdmin,
} from "../shared/permissions";
import { api, ApiError, errorMessage, json } from "./api";
import { Brand, ErrorNotice, useMedia } from "./ui";
import Login from "./Login";
import Settings from "./Settings";
import { usePreference } from "./usePreference";
import { useNotificationSounds } from "./sounds";
import { useWorkspaceRoute } from "./routing";
import { Link, useLocation } from "react-router";
import Navigation, { displayName, isSelfDm } from "./Navigation";
import { Details } from "./Details";
import MembersDialog from "./ChannelMembers";
import ChatHeader from "./ChatHeader";
import MessageRow from "./MessageRow";
import CreateConversation from "./CreateConversation";
import { useTimeline } from "./useTimeline";
import { useActivity } from "./useActivity";
import Library from "./Library";
import Thread from "./Thread";
import Composer from "./Composer";
import Admin from "./Admin";
import ChannelBrowser from "./ChannelBrowser";
import ChannelSettings, { confirmLeave } from "./ChannelSettings";
import CreateWorkspace from "./CreateWorkspace";
import WorkspaceAdmin from "./WorkspaceAdmin";
import IncomingHuddles, { type IncomingCall } from "./IncomingHuddle";
import { RING_MS, ringsFor } from "./huddle-state";
import type { MessageEvent } from "./message-state";
import { huddleWindowTarget } from "./huddle-window";
import {
  abilitiesFor,
  longDate,
  sidebarConversations,
  workspaceActor,
} from "./workspaces";
const Huddle = lazy(() => import("./Huddle"));
const HuddleWindow = lazy(() => import("./HuddleWindow"));

const day = (date: string) =>
  new Date(date).toLocaleDateString([], {
    weekday: "long",
    month: "long",
    day: "numeric",
  });

export default function App() {
  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [startupError, setStartupError] = useState("");
  // A huddle moved to a window of its own runs just the huddle there.
  const { pathname, search } = useLocation();
  const windowed = huddleWindowTarget(pathname, search);
  const loadConfig = useCallback(
    () => api<PublicConfig>("/config").then(setConfig),
    [],
  );
  const logout = useCallback(() => setUser(null), []);
  useEffect(() => {
    void Promise.all([
      loadConfig(),
      api<{ user: User }>("/me")
        .then((result) => setUser(result.user))
        .catch((e) => {
          if (!(e instanceof ApiError && e.status === 401)) throw e;
        }),
    ])
      .catch((e) => setStartupError(errorMessage(e)))
      .finally(() => setLoading(false));
  }, [loadConfig]);
  if (loading)
    return (
      <div className="boot-screen">
        <Brand />
        <p>Opening your workspace…</p>
      </div>
    );
  if (startupError)
    return (
      <div className="boot-screen">
        <ErrorNotice message={startupError} />
        <button className="primary" onClick={() => location.reload()}>
          Try again
        </button>
      </div>
    );
  if (!user) return <Login config={config!} onLogin={setUser} />;
  if (windowed)
    return (
      <Suspense
        fallback={
          <div className="boot-screen">
            <Brand />
            <p>Opening the huddle…</p>
          </div>
        }
      >
        <HuddleWindow
          config={config!}
          user={user}
          conversationId={windowed.conversationId}
          windowId={windowed.windowId}
          onLogout={logout}
        />
      </Suspense>
    );
  return (
    <Workspace
      config={config!}
      user={user}
      onLogout={logout}
      onConfigChanged={loadConfig}
    />
  );
}
function Workspace({
  config,
  user: initialUser,
  onLogout,
  onConfigChanged,
}: {
  config: PublicConfig;
  user: User;
  onLogout: () => void;
  onConfigChanged: () => Promise<unknown>;
}) {
  const mobile = useMedia("(max-width: 800px)");
  const wide = useMedia("(min-width: 1220px)");
  const [sidebar, setSidebar] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [users, setUsers] = useState<User[]>([]);
  // The workspaces the person belongs to, and those they may join.
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [joinable, setJoinable] = useState<Workspace[]>([]);
  const [error, setError] = useState("");
  const people = useMemo(
    () => new Map(users.map((person) => [person.id, person])),
    [users],
  );
  const user = people.get(initialUser.id) ?? initialUser;
  const activity = useActivity(user.id, setError);
  const { handleActivity, online, savedIds, dndUntil } = activity;
  const { notify, settings: sounds } = useNotificationSounds(
    user.id,
    conversations,
    dndUntil,
  );
  const [remembered, remember] = usePreference(user.id, "workspace", "");
  const route = useWorkspaceRoute({
    rooms: conversations,
    workspaces,
    loaded,
    user,
    callsEnabled: config.callsEnabled,
    remembered,
  });
  const { selection, view: dialog, workspace } = route;
  const selectedId = selection?.id ?? null;
  // The next visit without a link opens the workspace used last.
  useEffect(() => {
    if (
      loaded &&
      !route.unavailable &&
      workspace &&
      workspace.id !== remembered
    )
      remember(workspace.id);
  }, [loaded, route.unavailable, workspace?.id, remembered]);
  const actor = workspaceActor(user, workspace);
  const moderator = isWorkspaceAdmin(actor);
  const can = selection && abilitiesFor(actor, selection, workspace);
  const [enterToSend, setEnterToSend] = usePreference(
    user.id,
    "enterToSend",
    false,
  );
  const [mobileOpen, setMobileOpen] = useState(false);

  const [connected, setConnected] = useState(false);
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;
  // Direct message huddles that ring for this person, and the one they just
  // answered, which connects as soon as its huddle opens.
  const [incoming, setIncoming] = useState<IncomingCall[]>([]);
  const [answered, setAnswered] = useState<{ id: string; at: number }>();
  // The browser window a huddle moved to, while it is open.
  const [huddleWindow, setHuddleWindow] = useState<{
    conversationId: string;
    window: Window;
  }>();
  useEffect(() => {
    if (!huddleWindow) return;
    const timer = setInterval(() => {
      if (huddleWindow.window.closed) setHuddleWindow(undefined);
    }, 1000);
    return () => clearInterval(timer);
  }, [huddleWindow]);
  const resting = !!dndUntil && Date.parse(dndUntil) > Date.now();
  const ringing = useEffectEvent((event: MessageEvent) => {
    if (event.type === "message.deleted") {
      setIncoming((list) =>
        list.filter((call) => call.message.id !== event.messageId),
      );
      return false;
    }
    if (event.type === "message.reactions" || !event.message.huddle)
      return false;
    const { message } = event;
    const rings =
      !resting &&
      ringsFor(
        message,
        conversations.find((c) => c.id === message.conversationId),
        user.id,
      );
    if (event.type === "message.created") {
      if (rings)
        setIncoming((list) => [
          ...list.filter((call) => call.message.id !== message.id),
          { message, until: Date.now() + RING_MS },
        ]);
      return rings;
    }
    // Stop when they join, decline or the huddle ends, also in other tabs.
    setIncoming((list) =>
      list.flatMap((call) =>
        call.message.id !== message.id
          ? [call]
          : rings
            ? [{ ...call, message }]
            : [],
      ),
    );
    return false;
  });
  useEffect(() => {
    if (!incoming.length) return;
    const next = Math.min(...incoming.map((call) => call.until));
    const timer = setTimeout(
      () =>
        setIncoming((list) => list.filter((call) => call.until > Date.now())),
      Math.max(0, next - Date.now()) + 50,
    );
    return () => clearTimeout(timer);
  }, [incoming]);
  useEffect(() => {
    if (resting) setIncoming([]);
  }, [resting]);
  const soundFor = useEffectEvent((event: MessageEvent) => {
    // A ringing huddle plays its own repeating ring instead of the chime.
    if (ringing(event) || event.type !== "message.created") return;
    // The open huddle's chat counts new messages on its Chat button instead.
    if (
      event.message.threadOnly &&
      ((dialog === "huddle" && event.message.conversationId === selectedId) ||
        event.message.conversationId === huddleWindow?.conversationId)
    )
      return;
    notify(event.message, event.alertIds);
  });

  const title = selection
    ? displayName(selection, people, user.id)
    : (workspace?.name ?? config.name);
  const selfDm = selection ? isSelfDm(selection, user.id) : false;
  const joinedRef = useRef(false);
  joinedRef.current = Boolean(selection?.joined);
  const directoryGeneration = useRef(0);
  const latestDirectory = useRef<Promise<void>>(Promise.resolve());
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // When the inbox and the whole directory were last fetched: live events
  // refresh them at most every half second and every second, so a busy
  // workspace doesn't flood the server (it limits requests per person).
  const inboxFetched = useRef(0);
  const directoryFetched = useRef(0);
  const refreshInbox = useCallback(() => {
    if (refreshTimer.current) return;
    refreshTimer.current = setTimeout(
      () => {
        refreshTimer.current = null;
        inboxFetched.current = Date.now();
        const generation = directoryGeneration.current;
        void api<{ conversations: Conversation[] }>("/conversations")
          .then((data) => {
            if (generation === directoryGeneration.current)
              setConversations(data.conversations);
          })
          .catch(() => {});
      },
      Math.max(150, inboxFetched.current + 500 - Date.now()),
    );
  }, []);
  const timeline = useTimeline(
    selection,
    // Beside the conversation, a thread or the details leave it in view.
    mobileOpen ||
      ![
        "room",
        "home",
        "message",
        ...(mobile ? [] : ["details", "thread"]),
      ].includes(dialog ?? ""),
    refreshInbox,
    setError,
    route.messageId,
  );
  const {
    messages: visibleMessages,
    loading,
    hasMore,
    hasNewer,
    load,
    receive,
    setMessages,
  } = timeline;
  const members = useMemo(
    () => users.filter((person) => selection?.memberIds.includes(person.id)),
    [selection, users],
  );
  const scopedPeople = useMemo(
    () => new Map(members.map((person) => [person.id, person])),
    [members],
  );
  // Conversations, people and workspaces change together, so they come in
  // one snapshot. A load that a newer one overtakes settles when that one
  // does, so whoever awaits a reload sees the directory it asked for.
  const directoryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadDirectory = useCallback(() => {
    // It covers whatever changes and messages were announced until now.
    for (const timer of [directoryTimer, refreshTimer]) {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    }
    directoryFetched.current = inboxFetched.current = Date.now();
    const generation = ++directoryGeneration.current;
    const request = (async () => {
      const directory = await api<{
        conversations: Conversation[];
        users: User[];
        workspaces: Workspace[];
        joinable: Workspace[];
      }>("/directory");
      if (generation !== directoryGeneration.current)
        return latestDirectory.current;
      setConversations(directory.conversations);
      setUsers(directory.users);
      setWorkspaces(directory.workspaces);
      setJoinable(directory.joinable);
      setLoaded(true);
    })();
    latestDirectory.current = request;
    return request;
  }, []);
  // Changes come in bursts, such as several people joining, and often right
  // after a change of this person's own, which reloads anyway: one reload
  // answers them all.
  const changedDirectory = useCallback(() => {
    if (directoryTimer.current) return;
    directoryTimer.current = setTimeout(
      () => {
        directoryTimer.current = null;
        void loadDirectory().catch(() => {});
      },
      Math.max(150, directoryFetched.current + 1000 - Date.now()),
    );
  }, [loadDirectory]);
  useEffect(() => {
    void loadDirectory().catch((e) => setError(errorMessage(e)));
    return () => {
      for (const timer of [directoryTimer, refreshTimer])
        if (timer.current) clearTimeout(timer.current);
    };
  }, [loadDirectory]);
  useEffect(() => {
    setMobileOpen(false);
    setError("");
  }, [selectedId, selection?.joined]);
  useEffect(() => {
    const events = new EventSource("/api/events");
    let reconnect = false;
    events.onmessage = (event) => {
      const data: RealtimeEvent = JSON.parse(event.data);
      handleActivity(data);
      if (data.type === "ready") {
        setConnected(true);
        void loadDirectory().catch(() => {});
        const id = selectedRef.current;
        if (reconnect && id && joinedRef.current) void load(id);
        reconnect = true;
      } else if (data.type === "conversations.changed") changedDirectory();
      else if (data.type === "inbox.changed") refreshInbox();
      else if ("message" in data || "messageId" in data) {
        soundFor(data);
        if (data.type !== "message.reactions") refreshInbox();
        receive(data);
      }
    };
    events.onerror = () => {
      setConnected(false);
      void api("/me").catch((e) => {
        if (e instanceof ApiError && e.status === 401) onLogout();
      });
    };
    return () => events.close();
  }, [
    loadDirectory,
    changedDirectory,
    load,
    onLogout,
    receive,
    refreshInbox,
    handleActivity,
  ]);
  const openNav = useCallback(
    () => (mobile ? setMobileOpen(true) : setSidebar(true)),
    [mobile],
  );
  useEffect(() => {
    if (!mobile) setMobileOpen(false);
  }, [mobile]);
  function select(id: string) {
    const room = conversations.find((c) => c.id === id);
    if (room && (selectedId !== id || dialog !== "room")) route.select(room);
    setMobileOpen(false);
  }
  // A conversation that was deleted, or a private one the person left, has
  // nothing left to show: go to the workspace's next one at once instead of
  // waiting for the directory to catch up.
  function gone(id: string) {
    setConversations((list) => list.filter((c) => c.id !== id));
    route.leave();
    void loadDirectory().catch(() => {});
  }
  async function joinWorkspace(id: string) {
    await api(`/workspaces/${id}/join`, json("POST"));
    await loadDirectory();
  }
  async function openJoined(id: string) {
    try {
      await joinWorkspace(id);
      setMobileOpen(false);
      route.openWorkspace(id);
    } catch (e) {
      setError(errorMessage(e));
    }
  }
  async function leaveWorkspace(id: string) {
    try {
      await api(`/workspaces/${id}/leave`, json("POST"));
      await loadDirectory();
      setMobileOpen(false);
      route.goHome();
    } catch (e) {
      setError(errorMessage(e));
    }
  }
  async function createdWorkspace(created: Workspace) {
    await loadDirectory();
    setMobileOpen(false);
    route.openWorkspace(created.id);
  }
  function leaveChannel(c: Conversation) {
    if (!confirmLeave(c)) return;
    void api(`/conversations/${c.id}/leave`, json("POST"))
      .then(() => (c.private ? gone(c.id) : loadDirectory()))
      .catch(failed);
  }
  function openHuddle() {
    // A huddle in its own window: bring that window forward.
    if (
      huddleWindow?.conversationId === selectedId &&
      !huddleWindow.window.closed
    )
      huddleWindow.window.focus();
    else route.open("huddle");
  }
  // Opening a huddle answers it, wherever it was opened from.
  useEffect(() => {
    if (dialog === "huddle" && selectedId)
      setIncoming((list) =>
        list.filter((call) => call.message.conversationId !== selectedId),
      );
  }, [dialog, selectedId]);
  function answer(call: IncomingCall) {
    const room = conversations.find(
      (c) => c.id === call.message.conversationId,
    );
    setIncoming((list) => list.filter((c) => c.message.id !== call.message.id));
    if (!room) return;
    setAnswered({ id: room.id, at: Date.now() });
    setMobileOpen(false);
    route.openHuddle(room);
  }
  function decline(call: IncomingCall) {
    setIncoming((list) => list.filter((c) => c.message.id !== call.message.id));
    void api(`/messages/${call.message.id}/huddle/decline`, json("POST")).catch(
      () => {},
    );
  }
  async function send(
    markdown: string,
    attachmentIds: string[],
    giphyId?: string,
  ) {
    const id = selectedId;
    if (!id) return;
    const result = await api<{ message: Message }>(
      `/conversations/${id}/messages`,
      json("POST", { markdown, attachmentIds, giphyId }),
    );
    if (selectedRef.current === id) timeline.sent(result.message);
  }
  async function togglePin(message: Message) {
    await api(
      `/messages/${message.id}/pin`,
      json(message.pinned ? "DELETE" : "PUT"),
    );
    setMessages((list) =>
      list.map((m) =>
        m.id === message.id ? { ...m, pinned: !message.pinned } : m,
      ),
    );
  }
  const onTyping = useCallback(
    (typing: boolean) => {
      if (selectedId)
        void api(
          `/conversations/${selectedId}/typing`,
          json("PUT", { typing }),
        ).catch(() => {});
    },
    [selectedId],
  );
  const typing = selection ? activity.typingLabel(selection.id, members) : "";
  function failed(e: unknown) {
    setError(errorMessage(e));
  }
  // A thread or the details open in a panel beside the conversation, one at a
  // time. Wide screens show a channel's details unless they were closed.
  const threadOpen = !!(route.threadId && selection);
  const panelOpen =
    !!selection?.joined &&
    !threadOpen &&
    (dialog === "details" ||
      (wide && selection.kind === "channel" && !route.detailsHidden));
  const rooms = workspace
    ? conversations.filter((c) => c.workspaceId === workspace.id)
    : [];
  const creates = !!workspace && canCreateChannel(actor, workspace);
  const browses = !!workspace && canBrowseChannels(actor);
  return (
    <div className="workspace">
      <Navigation
        mobile={mobile}
        open={mobile ? mobileOpen : sidebar}
        onOpen={openNav}
        onClose={() => (mobile ? setMobileOpen(false) : setSidebar(false))}
        workspace={workspace}
        workspaces={workspaces}
        joinable={joinable}
        user={user}
        connected={connected}
        online={online}
        typing={activity.typing}
        paused={!!dndUntil}
        people={people}
        conversations={
          workspace
            ? sidebarConversations(conversations, workspace.id, selectedId)
            : []
        }
        allConversations={conversations}
        selectedId={selectedId}
        onSelect={select}
        onDialog={(action) => {
          setMobileOpen(false);
          route.open(action);
        }}
        onWorkspace={(id) => {
          setMobileOpen(false);
          route.openWorkspace(id);
        }}
        onJoinWorkspace={openJoined}
        onLeaveWorkspace={leaveWorkspace}
      />
      <main className="chat-main">
        <ChatHeader
          mobile={mobile}
          navOpen={sidebar}
          openNav={openNav}
          conversation={selection}
          title={title}
          people={people}
          self={user.id}
          openMembers={() => route.open("members")}
          callsEnabled={config.callsEnabled}
          joinCall={openHuddle}
          huddleWindow={huddleWindow?.conversationId === selectedId}
          liveHuddle={visibleMessages.some(
            (message) => message.huddleState?.endedAt === null,
          )}
          detailsOpen={panelOpen}
          toggleDetails={() => route.setDetails(!panelOpen)}
        />
        <div className="chat-area">
          <div className="thread">
            {error && (
              <div className="chat-error">
                <ErrorNotice message={error} />
                <button
                  className="icon-button"
                  aria-label="Dismiss error"
                  onClick={() => setError("")}
                >
                  <X size={16} />
                </button>
              </div>
            )}
            {!loaded ? (
              <p role="status" className="loading-messages">
                Opening conversation…
              </p>
            ) : route.unavailable ? (
              <div className="workspace-empty">
                <h2>This view isn't available</h2>
                <p>The link may be incorrect, or you may not have access.</p>
                <Link className="primary" to="/" replace>
                  Back to workspace
                </Link>
              </div>
            ) : !workspace ? (
              <div className="workspace-empty">
                <span className="welcome-icon">
                  <Building2 size={32} />
                </span>
                <h2>You're not in a workspace yet</h2>
                <p>
                  {joinable.length
                    ? "Join a workspace to start talking with your team."
                    : user.role === "admin"
                      ? "Create a workspace for your team."
                      : "Ask an owner or admin of a workspace to add you."}
                </p>
                {joinable.length > 0 && (
                  <ul className="join-list" aria-label="Workspaces to join">
                    {joinable.map((other) => (
                      <li key={other.id}>
                        <span>
                          <strong>{other.name}</strong>
                          {other.description && (
                            <small>{other.description}</small>
                          )}
                        </span>
                        <button
                          className="secondary small"
                          onClick={() => void openJoined(other.id)}
                        >
                          Join {other.name}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {user.role === "admin" && (
                  <button
                    className="primary"
                    onClick={() => route.open("newWorkspace")}
                  >
                    <Plus size={16} />
                    Create a workspace
                  </button>
                )}
              </div>
            ) : !selection ? (
              <div className="workspace-empty">
                <span className="welcome-icon">
                  <MessageCircle size={34} />
                </span>
                <h2>Welcome to {workspace.name}</h2>
                <p>
                  {creates
                    ? "Create a channel for your team or start a direct message."
                    : browses
                      ? "Find a channel to join or start a direct message."
                      : "Start a direct message, or ask an admin to add you to a channel."}
                </p>
                <div className="button-row">
                  {creates && (
                    <button
                      className="primary"
                      onClick={() => route.open("channel")}
                    >
                      <Plus size={16} />
                      Create a channel
                    </button>
                  )}
                  {browses && (
                    <button
                      className="secondary"
                      onClick={() => route.open("browse")}
                    >
                      Browse channels
                    </button>
                  )}
                  <button
                    className="secondary"
                    onClick={() => route.open("dm")}
                  >
                    Message someone
                  </button>
                </div>
              </div>
            ) : (
              <>
                {selection.firstUnreadId && !loading && (
                  <div className="unread-banner">
                    <button
                      onClick={() => timeline.jump(selection.firstUnreadId!)}
                    >
                      {selection.unreadCount} unread
                      {selection.mentionCount > 0
                        ? ` · ${selection.mentionCount} @`
                        : ""}{" "}
                      · Jump to first unread
                    </button>
                  </div>
                )}
                <div
                  className="message-scroll"
                  ref={timeline.scrollRef}
                  aria-label="Conversation messages"
                  onScroll={timeline.onScroll}
                >
                  {hasMore && visibleMessages.length > 0 && (
                    <button
                      className="older-messages"
                      onClick={() =>
                        void load(selection.id, {
                          before: visibleMessages[0].id,
                        })
                      }
                      disabled={timeline.paging}
                    >
                      Load earlier messages
                    </button>
                  )}
                  {!loading && !visibleMessages.length && (
                    <div className="channel-welcome">
                      <span className="welcome-icon">
                        {selection.kind === "dm" ? (
                          <MessageCircle size={31} />
                        ) : (
                          <Hash size={34} />
                        )}
                      </span>
                      <h2>
                        {selection.kind === "dm"
                          ? title
                          : `Welcome to #${title}`}
                      </h2>
                      <p>
                        {selection.description ||
                          (selection.kind === "dm"
                            ? selfDm
                              ? "Jot down notes, save links, or keep files handy for yourself."
                              : "Send the first message in this conversation."
                            : "Share a message or a file with your team.")}
                      </p>
                      <span className="welcome-meta">
                        {selection.private ? (
                          <LockKeyhole size={13} />
                        ) : (
                          <Users size={14} />
                        )}
                        {selection.kind === "dm"
                          ? selfDm
                            ? "Only visible to you"
                            : "Private conversation"
                          : selection.private
                            ? "Private channel · invitees only"
                            : `Open to everyone in ${workspace.name}`}
                      </span>
                    </div>
                  )}
                  {loading && (
                    <p className="loading-messages" role="status">
                      Loading messages…
                    </p>
                  )}
                  {visibleMessages.map((message, index) => (
                    <div
                      key={message.id}
                      data-message-id={message.id}
                      className={
                        timeline.highlight === message.id
                          ? "message-target"
                          : undefined
                      }
                    >
                      {(index === 0 ||
                        day(visibleMessages[index - 1].createdAt) !==
                          day(message.createdAt)) && (
                        <div className="date-divider">
                          <span>{day(message.createdAt)}</span>
                        </div>
                      )}
                      {timeline.divider === message.id && (
                        <div className="date-divider unread-divider">
                          <span>New messages</span>
                        </div>
                      )}
                      <MessageRow
                        saved={savedIds.has(message.id)}
                        onSave={() =>
                          void activity.toggleSave(message).catch(failed)
                        }
                        onPin={() => void togglePin(message).catch(failed)}
                        onThread={() =>
                          route.openThread(message.threadRootId ?? message.id)
                        }
                        people={people}
                        message={message}
                        giphyEnabled={config.giphyEnabled}
                        openHuddle={
                          config.callsEnabled ? openHuddle : undefined
                        }
                        readOnly={selection.archived}
                        moderator={moderator}
                        onReacted={(reactions) => {
                          // An SSE echo or a newer reaction can beat this response.
                          setMessages((list) =>
                            list.map((m) =>
                              m.id === message.id &&
                              m.reactions === message.reactions
                                ? { ...m, reactions }
                                : m,
                            ),
                          );
                        }}
                        user={user}
                        onError={setError}
                        onUpdated={(updated) =>
                          receive({ type: "message.updated", message: updated })
                        }
                        onDeleted={() =>
                          receive({
                            type: "message.deleted",
                            messageId: message.id,
                            conversationId: message.conversationId,
                          })
                        }
                      />
                    </div>
                  ))}
                  {hasNewer && (
                    <div className="timeline-pages">
                      {visibleMessages.length > 0 && (
                        <button
                          className="text-button"
                          disabled={timeline.paging}
                          onClick={() =>
                            void load(selection.id, {
                              after: visibleMessages.at(-1)!.id,
                            })
                          }
                        >
                          Load newer messages
                        </button>
                      )}
                      <button
                        className="text-button"
                        onClick={() => void load(selection.id)}
                      >
                        Jump to latest
                      </button>
                    </div>
                  )}
                </div>
                {selection.archived ? (
                  <div className="channel-notice">
                    <Archive size={20} aria-hidden="true" />
                    <p>
                      {selection.archivedAt
                        ? `This channel was archived on ${longDate(selection.archivedAt)}. Its history is read-only.`
                        : "This channel was archived. Its history is read-only."}
                    </p>
                    {can?.unarchive && (
                      <button
                        className="primary small"
                        onClick={() =>
                          void api(
                            `/conversations/${selection.id}/unarchive`,
                            json("POST"),
                          )
                            .then(loadDirectory)
                            .catch(failed)
                        }
                      >
                        Unarchive channel
                      </button>
                    )}
                  </div>
                ) : selection.joined && can && !can.post && can.reply ? (
                  <div className="channel-notice">
                    <Megaphone size={20} aria-hidden="true" />
                    <p>
                      Only channel managers, owners and admins can post in #
                      {title}. You can still reply in threads.
                    </p>
                  </div>
                ) : selection.joined ? (
                  <div className="composer-wrap">
                    <div className="typing-indicator" role="status">
                      {typing}
                    </div>
                    <Composer
                      members={members}
                      draftKey={`${user.id}.${selection.id}`}
                      onTyping={onTyping}
                      key={selection.id}
                      conversationId={selection.id}
                      onSend={send}
                      enterToSend={enterToSend}
                      giphyEnabled={config.giphyEnabled}
                      maxUploadBytes={config.maxUploadBytes}
                    />
                    <div className="composer-footnote">
                      {selection.private ? (
                        <LockKeyhole size={14} />
                      ) : (
                        <Users size={14} />
                      )}
                      <span>
                        {selfDm
                          ? "Only visible to you"
                          : selection.kind === "dm" || selection.private
                            ? "Private conversation"
                            : "Visible to channel members"}
                      </span>
                      <button
                        type="button"
                        title="Change keyboard settings"
                        aria-haspopup="dialog"
                        onClick={() => route.open("keyboard")}
                      >
                        {enterToSend ? "Enter" : "⌘ / Ctrl + Enter"} to send
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="join-panel">
                    <h3>You're previewing #{title}</h3>
                    <p>
                      Join this channel to read messages, share files, and join
                      huddles.
                    </p>
                    {can?.join && (
                      <button
                        className="primary"
                        onClick={() =>
                          void api(
                            `/conversations/${selection.id}/join`,
                            json("POST"),
                          )
                            .then(loadDirectory)
                            .catch((e) => setError(errorMessage(e)))
                        }
                      >
                        Join channel
                      </button>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </main>
      {route.threadId && selection ? (
        <Thread
          key={route.threadId}
          conversationId={selection.id}
          room={{ kind: selection.kind, name: title }}
          threadId={route.threadId}
          messageId={route.threadMessageId}
          onPromote={(id) => route.openThread(id, true)}
          user={user}
          people={scopedPeople}
          config={config}
          enterToSend={enterToSend}
          onClose={route.close}
          subscribe={timeline.subscribe}
          savedIds={savedIds}
          onSave={activity.toggleSave}
          onPin={togglePin}
          onTyping={onTyping}
          readOnly={selection.archived}
          moderator={moderator}
          canAlsoSend={!!can?.post}
        />
      ) : (
        selection &&
        can &&
        panelOpen && (
          <Details
            key={selection.id}
            conversation={selection}
            people={people}
            self={user}
            messages={visibleMessages}
            online={online}
            abilities={can}
            // On a phone the details are a sheet the pins replace.
            onPins={() => route.open("pins", dialog === "details" && mobile)}
            onMute={() =>
              void api(
                `/conversations/${selection.id}/mute`,
                json("PUT", { muted: !selection.muted }),
              )
                .then(loadDirectory)
                .catch(failed)
            }
            onSettings={() => route.open("settings")}
            onAddPeople={() =>
              route.open("members", false, { addPeople: true })
            }
            onLeave={() => leaveChannel(selection)}
            onClose={() => route.setDetails(false)}
          />
        )
      )}
      {(dialog === "pins" || dialog === "search" || dialog === "saved") && (
        <Library
          mode={dialog}
          workspaceId={workspace?.id}
          conversations={rooms}
          conversationId={selection?.id}
          people={people}
          user={user}
          onClose={() => route.close()}
          onJump={route.openMessage}
        />
      )}
      {(dialog === "channel" || dialog === "dm") && workspace && (
        <CreateConversation
          kind={dialog}
          users={users}
          user={user}
          workspace={workspace}
          onClose={() => route.close()}
          onCreated={async (c) => {
            await loadDirectory();
            route.select(c, true);
            setMobileOpen(false);
          }}
        />
      )}
      {dialog === "browse" && workspace && (
        <ChannelBrowser
          workspace={workspace}
          conversations={conversations}
          user={user}
          onClose={() => route.close()}
          onOpen={(c) => route.select(c)}
          onCreate={() => route.open("channel")}
          onChanged={loadDirectory}
        />
      )}
      {dialog === "settings" && selection && (
        <ChannelSettings
          conversation={selection}
          workspace={workspace}
          user={user}
          people={people}
          onClose={() => route.close()}
          onChanged={loadDirectory}
          onGone={() => gone(selection.id)}
        />
      )}
      {(dialog === "adminMembers" ||
        dialog === "adminChannels" ||
        dialog === "adminSettings") &&
        workspace && (
          <WorkspaceAdmin
            workspace={workspace}
            tab={
              dialog === "adminMembers"
                ? "members"
                : dialog === "adminChannels"
                  ? "channels"
                  : "settings"
            }
            setTab={(tab) =>
              route.open(
                tab === "members"
                  ? "adminMembers"
                  : tab === "channels"
                    ? "adminChannels"
                    : "adminSettings",
                true,
              )
            }
            user={user}
            conversations={conversations}
            onClose={() => route.close()}
            onChanged={loadDirectory}
            onOpenChannel={(c) => route.select(c)}
            onChannelGone={(id) => {
              setConversations((list) => list.filter((c) => c.id !== id));
              void loadDirectory().catch(() => {});
            }}
            onDeleted={async () => {
              await loadDirectory();
              route.goHome();
            }}
          />
        )}
      {(dialog === "people" ||
        dialog === "workspaces" ||
        dialog === "authentication") && (
        <Admin
          tab={dialog}
          setTab={(tab) => route.open(tab, true)}
          serverName={config.name}
          currentUserId={user.id}
          workspaces={workspaces}
          joinable={joinable}
          onClose={() => route.close()}
          onChanged={async () => {
            await Promise.all([loadDirectory(), onConfigChanged()]);
          }}
          onOpenWorkspace={(id) => route.openWorkspace(id)}
          onJoinWorkspace={joinWorkspace}
          onCreatedWorkspace={createdWorkspace}
        />
      )}
      {dialog === "newWorkspace" && (
        <CreateWorkspace
          onClose={() => route.close()}
          onCreated={createdWorkspace}
        />
      )}
      {(dialog === "account" || dialog === "keyboard") && (
        <Settings
          sounds={sounds}
          dndUntil={dndUntil}
          preferences={activity.preferences}
          focusKeyboard={dialog === "keyboard"}
          enterToSend={enterToSend}
          onEnterToSend={setEnterToSend}
          user={user}
          onClose={() => route.close()}
          onLogout={onLogout}
          onUser={(updated) =>
            setUsers((current) =>
              current.map((person) =>
                person.id === updated.id ? updated : person,
              ),
            )
          }
        />
      )}
      {dialog === "members" && selection && (
        <MembersDialog
          online={online}
          conversation={selection}
          people={people}
          users={users}
          self={user}
          workspace={workspace}
          addPeople={route.addPeople}
          onClose={() => route.close()}
          onChanged={loadDirectory}
          onGone={() => gone(selection.id)}
        />
      )}
      {dialog === "huddle" && selection && (
        <div className="huddle-overlay">
          <Suspense
            fallback={<div className="boot-screen">Opening huddle…</div>}
          >
            <Huddle
              user={user}
              conversationId={selection.id}
              kind={selection.kind}
              title={selection.kind === "channel" ? `#${title}` : title}
              people={scopedPeople}
              chat={{
                room: selection,
                config,
                enterToSend,
                subscribe: timeline.subscribe,
                savedIds,
                onSave: activity.toggleSave,
                onPin: togglePin,
                onTyping,
                moderator,
              }}
              autoJoin={
                answered?.id === selection.id &&
                Date.now() - answered.at < 15_000
              }
              onAutoJoined={() => setAnswered(undefined)}
              onLeave={route.close}
              onMoved={(moved) => {
                setHuddleWindow({
                  conversationId: selection.id,
                  window: moved,
                });
                route.close();
              }}
            />
          </Suspense>
        </div>
      )}
      <IncomingHuddles
        calls={incoming}
        conversations={conversations}
        people={people}
        user={user}
        silent={!sounds.huddles[0] || dialog === "huddle" || !!huddleWindow}
        ring={() => sounds.play("huddles")}
        onJoin={answer}
        onDecline={decline}
      />
    </div>
  );
}
