import {
  lazy,
  Suspense,
  useState,
  useEffect,
  useRef,
  useCallback,
  useMemo,
} from "react";
import { Hash, LockKeyhole, MessageCircle, Plus, Users, X } from "lucide-react";
import type {
  Conversation,
  Message,
  PublicConfig,
  RealtimeEvent,
  User,
} from "../shared/types";
import { replyPreview } from "../shared/replies";
import { api, ApiError, errorMessage, json } from "./api";
import { Brand, ErrorNotice, useMedia } from "./ui";
import Login from "./Login";
import Settings from "./Settings";
import { usePreference } from "./usePreference";
import { useNotificationSounds } from "./sounds";
import Navigation, { displayName, type NavDialog } from "./Navigation";
import { Details, MembersDialog } from "./Details";
import ChatHeader from "./ChatHeader";
import MessageRow from "./MessageRow";
import CreateConversation from "./CreateConversation";
import {
  applyMessageEvent,
  eventConversation,
  reconcileMessages,
  type MessageEvent,
} from "./message-state";
import Composer from "./Composer";
import Admin from "./Admin";
const Huddle = lazy(() => import("./Huddle"));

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
  const [panels, setPanels] = useState({ channel: true, dm: false });
  const [sheet, setSheet] = useState(false);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [users, setUsers] = useState<User[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [replyId, setReplyId] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [hasMore, setHasMore] = useState(false);
  const [olderBusy, setOlderBusy] = useState(false);
  const [error, setError] = useState("");
  const people = useMemo(
    () => new Map(users.map((person) => [person.id, person])),
    [users],
  );
  const user = people.get(initialUser.id) ?? initialUser;
  const { notify, settings: sounds } = useNotificationSounds(user.id);
  const [dialog, setDialog] = useState<
    NavDialog | "members" | "keyboard" | null
  >(null);
  const [enterToSend, setEnterToSend] = usePreference(
    user.id,
    "enterToSend",
    false,
  );
  const [mobileOpen, setMobileOpen] = useState(false);
  const [call, setCall] = useState<{ id: string; title: string } | null>(null);
  const [connected, setConnected] = useState(false);
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;
  const bottom = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const shouldScroll = useRef(true);
  const selection = conversations.find((c) => c.id === selectedId);
  const title = selection
    ? displayName(selection, people, user.id)
    : "Your workspace";
  const joinedRef = useRef(false);
  joinedRef.current = Boolean(selection?.joined);
  const messageGeneration = useRef(0);
  const inFlightEvents = useRef<MessageEvent[] | null>(null);
  const olderEvents = useRef<MessageEvent[] | null>(null);
  const receive = useCallback((data: MessageEvent) => {
    if (eventConversation(data) !== selectedRef.current) return;
    inFlightEvents.current?.push(data);
    if (data.type !== "message.created") olderEvents.current?.push(data);
    setMessages((list) => applyMessageEvent(list, data));
  }, []);
  const loadConversations = useCallback(async () => {
    const [a, b] = await Promise.all([
      api<{ conversations: Conversation[] }>("/conversations"),
      api<{ users: User[] }>("/users"),
    ]);
    setConversations(a.conversations);
    setUsers(b.users);
    setSelectedId((id) =>
      a.conversations.some((c) => c.id === id)
        ? id
        : a.conversations.find((c) => c.joined)?.id ||
          a.conversations[0]?.id ||
          null,
    );
  }, []);
  const loadMessages = useCallback(async (id: string, background = false) => {
    if (!background) setLoading(true);
    const generation = ++messageGeneration.current;
    inFlightEvents.current = [];
    try {
      const result = await api<{ messages: Message[]; hasMore: boolean }>(
        `/conversations/${id}/messages`,
      );
      if (
        selectedRef.current === id &&
        messageGeneration.current === generation
      ) {
        setMessages(
          reconcileMessages(result.messages, inFlightEvents.current ?? [], id),
        );
        setHasMore(result.hasMore);
      }
    } catch (e) {
      if (
        selectedRef.current === id &&
        messageGeneration.current === generation
      )
        setError(errorMessage(e));
    } finally {
      if (messageGeneration.current === generation) {
        inFlightEvents.current = null;
        if (selectedRef.current === id) setLoading(false);
      }
    }
  }, []);
  useEffect(() => {
    void loadConversations().catch((e) => setError(errorMessage(e)));
  }, [loadConversations]);
  useEffect(() => {
    setMessages([]);
    setReplyId(undefined);
    setHasMore(false);
    setSheet(false);
    setError("");
    shouldScroll.current = true;
    if (selectedId && selection?.joined) void loadMessages(selectedId);
    else setLoading(false);
  }, [selectedId, selection?.joined, loadMessages]);
  useEffect(() => {
    const events = new EventSource("/api/events");
    events.onmessage = (event) => {
      const data: RealtimeEvent = JSON.parse(event.data);
      if (data.type === "ready") {
        setConnected(true);
        void loadConversations().catch(() => {});
        const id = selectedRef.current;
        if (id && joinedRef.current) void loadMessages(id, true);
      } else if (data.type === "conversations.changed")
        void loadConversations().catch(() => {});
      else {
        if (data.type === "message.created") notify(data.message);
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
  }, [loadConversations, loadMessages, onLogout, receive]);
  useEffect(() => {
    if (shouldScroll.current)
      bottom.current?.scrollIntoView({ behavior: "instant" });
  }, [messages]);
  const openNav = useCallback(
    () => (mobile ? setMobileOpen(true) : setSidebar(true)),
    [mobile],
  );
  useEffect(() => {
    if (!mobile) setMobileOpen(false);
  }, [mobile]);
  useEffect(() => {
    if (wide) setSheet(false);
  }, [wide]);
  function select(id: string) {
    setSelectedId(id);
    setMobileOpen(false);
  }
  function openHuddle() {
    if (selection)
      setCall({
        id: selection.id,
        title: selection.kind === "channel" ? `#${title}` : title,
      });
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
      json("POST", { markdown, attachmentIds, replyToId: replyId, giphyId }),
    );
    if (selectedRef.current === id) {
      setReplyId((current) => (current === replyId ? undefined : current));
      shouldScroll.current = true;
      setMessages((list) =>
        list.some((m) => m.id === result.message.id)
          ? list
          : [...list, result.message],
      );
    }
  }
  async function older() {
    if (!selectedId || !messages[0]) return;
    setOlderBusy(true);
    const id = selectedId;
    const generation = messageGeneration.current;
    const pending: MessageEvent[] = [];
    olderEvents.current = pending;
    const oldHeight = scrollRef.current?.scrollHeight || 0;
    try {
      const result = await api<{ messages: Message[]; hasMore: boolean }>(
        `/conversations/${id}/messages?before=${messages[0].id}`,
      );
      if (
        selectedRef.current === id &&
        generation === messageGeneration.current
      ) {
        shouldScroll.current = false;
        const page = reconcileMessages(result.messages, pending, id);
        setMessages((list) => [
          ...page.filter((m) => !list.some((x) => x.id === m.id)),
          ...list,
        ]);
        setHasMore(result.hasMore);
        requestAnimationFrame(() => {
          if (scrollRef.current)
            scrollRef.current.scrollTop +=
              scrollRef.current.scrollHeight - oldHeight;
        });
      }
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      olderEvents.current = null;
      setOlderBusy(false);
    }
  }
  const visibleMessages = selection?.joined
    ? messages.filter((message) => message.conversationId === selectedId)
    : [];
  const original = replyId
    ? visibleMessages.find((m) => m.id === replyId)
    : undefined;
  const panelOpen = Boolean(
    selection?.joined && (wide ? panels[selection.kind] : sheet),
  );
  function updatePanel(open: boolean) {
    if (!wide) setSheet(open);
    else if (selection) setPanels({ ...panels, [selection.kind]: open });
  }
  return (
    <div className="workspace">
      <Navigation
        mobile={mobile}
        open={mobile ? mobileOpen : sidebar}
        onOpen={openNav}
        onClose={() => (mobile ? setMobileOpen(false) : setSidebar(false))}
        workspace={config.name}
        user={user}
        connected={connected}
        people={people}
        conversations={conversations}
        selectedId={selectedId}
        onSelect={select}
        onDialog={(action) => {
          setMobileOpen(false);
          setDialog(action);
        }}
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
          openMembers={() => setDialog("members")}
          callsEnabled={config.callsEnabled}
          joinCall={openHuddle}
          detailsOpen={panelOpen}
          toggleDetails={() => updatePanel(!panelOpen)}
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
            {!selection ? (
              <div className="workspace-empty">
                <span className="welcome-icon">
                  <MessageCircle size={34} />
                </span>
                <h2>Welcome to {config.name}</h2>
                <p>Create a channel for your team or start a direct message.</p>
                <div className="button-row">
                  <button
                    className="primary"
                    onClick={() => setDialog("channel")}
                  >
                    <Plus size={16} />
                    Create a channel
                  </button>
                  <button className="secondary" onClick={() => setDialog("dm")}>
                    Message someone
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div
                  className="message-scroll"
                  ref={scrollRef}
                  aria-label="Conversation messages"
                  onScroll={(e) => {
                    const el = e.currentTarget;
                    shouldScroll.current =
                      el.scrollHeight - el.scrollTop - el.clientHeight < 100;
                  }}
                >
                  {hasMore && (
                    <button
                      className="older-messages"
                      onClick={() => void older()}
                      disabled={olderBusy}
                    >
                      {olderBusy ? "Loading…" : "Load earlier messages"}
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
                            ? "Send the first message in this conversation."
                            : "Share a message or a file with your team.")}
                      </p>
                      <span className="welcome-meta">
                        {selection.private ? (
                          <LockKeyhole size={13} />
                        ) : (
                          <Users size={14} />
                        )}
                        {selection.kind === "dm"
                          ? "Private conversation"
                          : selection.private
                            ? "Private channel · invitees only"
                            : "Open to everyone in the workspace"}
                      </span>
                    </div>
                  )}
                  {loading && (
                    <p className="loading-messages" role="status">
                      Loading messages…
                    </p>
                  )}
                  {visibleMessages.map((message, index) => (
                    <div key={message.id}>
                      {(index === 0 ||
                        day(visibleMessages[index - 1].createdAt) !==
                          day(message.createdAt)) && (
                        <div className="date-divider">
                          <span>{day(message.createdAt)}</span>
                        </div>
                      )}
                      <MessageRow
                        people={people}
                        message={message}
                        giphyEnabled={config.giphyEnabled}
                        openHuddle={
                          config.callsEnabled ? openHuddle : undefined
                        }
                        onReply={() => setReplyId(message.id)}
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
                  <div ref={bottom} />
                </div>
                {selection.joined ? (
                  <div className="composer-wrap">
                    <Composer
                      key={selection.id}
                      conversationId={selection.id}
                      onSend={send}
                      enterToSend={enterToSend}
                      giphyEnabled={config.giphyEnabled}
                      replyTo={
                        replyId
                          ? original
                            ? replyPreview(original)
                            : null
                          : undefined
                      }
                      cancelReply={() => setReplyId(undefined)}
                      maxUploadBytes={config.maxUploadBytes}
                    />
                    <div className="composer-footnote">
                      {selection.private ? (
                        <LockKeyhole size={14} />
                      ) : (
                        <Users size={14} />
                      )}
                      <span>
                        {selection.kind === "dm" || selection.private
                          ? "Private conversation"
                          : "Visible to channel members"}
                      </span>
                      <button
                        type="button"
                        title="Change keyboard settings"
                        aria-haspopup="dialog"
                        onClick={() => setDialog("keyboard")}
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
                    <button
                      className="primary"
                      onClick={() =>
                        void api(
                          `/conversations/${selection.id}/join`,
                          json("POST"),
                        )
                          .then(loadConversations)
                          .catch((e) => setError(errorMessage(e)))
                      }
                    >
                      Join channel
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
          {selection && panelOpen && (
            <Details
              key={selection.id}
              conversation={selection}
              people={people}
              self={user}
              messages={visibleMessages}
              sheet={!wide}
              onClose={() => updatePanel(false)}
            />
          )}
        </div>
      </main>
      {(dialog === "channel" || dialog === "dm") && (
        <CreateConversation
          kind={dialog}
          users={users}
          self={user.id}
          onClose={() => setDialog(null)}
          onCreated={async (c) => {
            await loadConversations();
            setSelectedId(c.id);
            setDialog(null);
            setMobileOpen(false);
          }}
        />
      )}
      {dialog === "admin" && (
        <Admin
          workspaceName={config.name}
          currentUserId={user.id}
          onClose={() => setDialog(null)}
          onChanged={() => {
            void loadConversations();
            void onConfigChanged();
          }}
        />
      )}
      {(dialog === "account" || dialog === "keyboard") && (
        <Settings
          sounds={sounds}
          focusKeyboard={dialog === "keyboard"}
          enterToSend={enterToSend}
          onEnterToSend={setEnterToSend}
          user={user}
          onClose={() => setDialog(null)}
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
          conversation={selection}
          people={people}
          self={user}
          onClose={() => setDialog(null)}
        />
      )}
      {call && (
        <div className="huddle-overlay">
          <Suspense
            fallback={<div className="boot-screen">Opening huddle…</div>}
          >
            <Huddle
              user={user}
              conversationId={call.id}
              title={call.title}
              onLeave={() => setCall(null)}
            />
          </Suspense>
        </div>
      )}
    </div>
  );
}
