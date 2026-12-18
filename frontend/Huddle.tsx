import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  CarouselLayout,
  ConnectionQualityIndicator,
  ConnectionStateToast,
  FocusLayout,
  FocusLayoutContainer,
  FocusToggle,
  GridLayout,
  LayoutContextProvider,
  LiveKitRoom,
  MediaDeviceMenu,
  ParticipantName,
  ParticipantTile,
  RoomAudioRenderer,
  StartMediaButton,
  TrackMutedIndicator,
  VideoTrack,
  isTrackReference,
  useCreateLayoutContext,
  usePinnedTracks,
  useRoomContext,
  useTrackRefContext,
  useTrackToggle,
  useTracks,
  type TrackReference,
  type TrackReferenceOrPlaceholder,
} from "@livekit/components-react";
import {
  DisconnectReason,
  RoomEvent,
  Track,
  type LocalTrackPublication,
  type Room,
} from "livekit-client";
import "@livekit/components-styles";
import {
  ChevronUp,
  ExternalLink,
  Headphones,
  LoaderCircle,
  MessagesSquare,
  Mic,
  MicOff,
  MonitorUp,
  MonitorX,
  PhoneOff,
  ShieldCheck,
  Video,
  VideoOff,
  X,
} from "lucide-react";
import type {
  Conversation,
  HuddleState,
  Message,
  PublicConfig,
  User,
} from "../shared/types";
import { Avatar } from "./ui";
import { api, ApiError, json } from "./api";
import type { MessageEvent } from "./message-state";
import type { People } from "./Navigation";
import { ThreadBody } from "./Thread";
import { callStatus, elapsed } from "./huddle-state";
import { conversationUrl } from "./routing";
import {
  openHuddleWindow,
  withdrawHuddleHandoff,
  type HuddleHandoff,
} from "./huddle-window";
import "./huddle.css";

// What the huddle chat needs: it is the thread of the huddle's notice.
export interface HuddleChatProps {
  room: Pick<Conversation, "kind" | "name">;
  config: PublicConfig;
  enterToSend: boolean;
  subscribe: (fn: (event: MessageEvent) => void) => () => void;
  savedIds: ReadonlySet<string>;
  onSave: (message: Message) => Promise<void>;
  onPin: (message: Message) => Promise<void>;
  onTyping?: (typing: boolean) => void;
  // Workspace owners and admins delete other people's messages too.
  moderator?: boolean;
}
interface HuddleProps {
  conversationId: string;
  kind: "channel" | "dm";
  title: string;
  user: User;
  // Members of the conversation.
  people: People;
  chat: HuddleChatProps;
  // Connect at once: the person answered an incoming huddle, or the huddle
  // moved to this window.
  autoJoin?: boolean;
  onAutoJoined?: () => void;
  // Says whether they were in the call or still on the join screen.
  onLeave: (connected: boolean) => void;
  // Offer "Move to new window" in the call. Called once the new window has
  // taken over the call, with that window.
  onMoved?: (huddleWindow: Window) => void;
  // A huddle window: the huddle fills the browser window instead of a dialog.
  windowed?: boolean;
  // The state of the call in the window it moved from.
  handoff?: HuddleHandoff;
}
interface Connection {
  token: string;
  url: string;
  room: string;
}
// A note under the header: a move in progress, or what came of one.
interface Note {
  text: string;
  kind: "moving" | "info" | "screen";
}
// How long the new window may take to join before the call stays here.
const MOVE_TIMEOUT_MS = 30_000;

export default function Huddle(props: HuddleProps) {
  return <HuddleSession key={props.conversationId} {...props} />;
}

function useNow(interval: number | null) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!interval) return;
    const timer = setInterval(() => setNow(Date.now()), interval);
    return () => clearInterval(timer);
  }, [interval]);
  return now;
}

function HuddleSession({
  conversationId,
  kind,
  title,
  user,
  people,
  chat,
  autoJoin,
  onAutoJoined,
  onLeave,
  onMoved,
  windowed = false,
  handoff,
}: HuddleProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  const privacyId = useId();
  const chatHeadingId = useId();
  // A huddle that moved here starts as it was in the other window.
  const [microphone, setMicrophone] = useState(handoff?.microphone ?? false);
  const [camera, setCamera] = useState(handoff?.camera ?? false);
  const [joining, setJoining] = useState(false);
  const [connection, setConnection] = useState<Connection | null>(null);
  // LiveKit has connected the call (connection only holds its token).
  const [inCall, setInCall] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState<Note | null>(
    handoff?.screenShare
      ? {
          kind: "screen",
          text: "Screen sharing stopped when the huddle moved. Share your screen again from this window.",
        }
      : null,
  );
  // The window the call is moving to, until it has taken over.
  const [moving, setMoving] = useState<{ id: string; window: Window } | null>(
    null,
  );
  // The huddle's notice (with who is in it) and the root of its chat thread:
  // undefined until the server confirms the connection, null if unavailable.
  const [notice, setNotice] = useState<Message | null>(null);
  const [chatRoot, setChatRoot] = useState<string | null>();
  const [chatOpen, setChatOpen] = useState(handoff?.chat ?? false);
  const [unread, setUnread] = useState(0);
  const busy = useRef(false);
  const alive = useRef(true);
  const connected = useRef(false);
  const controller = useRef<AbortController | null>(null);
  const room = useRef<Room | null>(null);
  const movingRef = useRef(moving);
  movingRef.current = moving;
  const chatOpenRef = useRef(chatOpen);
  chatOpenRef.current = chatOpen;
  useLayoutEffect(() => {
    const modal = dialog.current;
    alive.current = true;
    modal?.showModal();
    return () => {
      alive.current = false;
      controller.current?.abort();
      if (movingRef.current) withdrawHuddleHandoff(movingRef.current.id);
      modal?.close();
    };
  }, []);
  useEffect(() => {
    // Closing or reloading the page leaves the call: say so while the page
    // can still send it.
    const hidden = () => reportLeft();
    window.addEventListener("pagehide", hidden);
    return () => window.removeEventListener("pagehide", hidden);
  }, []);
  useEffect(() => {
    if (!moving) return;
    const started = Date.now();
    const timer = setInterval(() => {
      const closed = moving.window.closed;
      if (!closed && Date.now() - started < MOVE_TIMEOUT_MS) return;
      withdrawHuddleHandoff(moving.id);
      setMoving(null);
      setNote({
        kind: "info",
        text: closed
          ? "The new window was closed, so the huddle stayed in this window."
          : "The new window didn't join the huddle, so it stayed in this window.",
      });
    }, 500);
    return () => clearInterval(timer);
  }, [moving]);
  useEffect(() => {
    if (!autoJoin) return;
    onAutoJoined?.();
    const timer = setTimeout(() => void join(), 0);
    return () => clearTimeout(timer);
    // Answering, or moving the call here, connects once, when it opens.
  }, []);
  useEffect(() => {
    if (!windowed) return;
    // As in the dialog, Escape never hangs up; it closes the chat, after any
    // dialog in front of the huddle, such as the emoji picker.
    const escape = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !document.querySelector("dialog:modal")
      )
        setChatOpen(false);
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [windowed]);
  const { subscribe } = chat;
  useEffect(
    () =>
      subscribe((event) => {
        if (event.type === "message.updated" && event.message.id === notice?.id)
          setNotice(event.message);
        else if (
          event.type === "message.created" &&
          chatRoot &&
          event.message.threadRootId === chatRoot &&
          event.message.author.id !== user.id &&
          !chatOpenRef.current
        )
          setUnread((count) => count + 1);
      }),
    [subscribe, notice?.id, chatRoot, user.id],
  );

  async function join() {
    if (busy.current) return;
    busy.current = true;
    setJoining(true);
    setInCall(false);
    setError("");
    setNotice(null);
    setChatRoot(undefined);
    const abort = new AbortController();
    controller.current = abort;
    try {
      const response = await fetch(
        `/api/conversations/${encodeURIComponent(conversationId)}/call`,
        { method: "POST", credentials: "same-origin", signal: abort.signal },
      );
      const result = await response.json();
      if (!response.ok)
        throw new Error(
          result.error ||
            (response.status === 503
              ? "Calls are not configured on this server yet."
              : "Unable to join this huddle."),
        );
      if (!result.token || !result.url || !result.room)
        throw new Error(
          "The call service returned an incomplete connection. Please try again.",
        );
      if (alive.current) setConnection(result);
    } catch (error) {
      if (alive.current && !abort.signal.aborted)
        setError(
          error instanceof Error
            ? error.message
            : "Unable to connect. Please try again.",
        );
    } finally {
      busy.current = false;
      if (alive.current) setJoining(false);
    }
  }

  async function announce() {
    const abort = controller.current!;
    // The control plane can take a moment to see a newly connected browser.
    for (const delay of [0, 500, 1500]) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      if (!alive.current || abort.signal.aborted) return;
      try {
        const { message } = await api<{ message: Message | null }>(
          `/conversations/${conversationId}/call/connected`,
          { method: "POST", signal: abort.signal },
        );
        if (!alive.current || abort.signal.aborted) return;
        setNotice(message);
        setChatRoot(message?.id ?? null);
        return;
      } catch (e) {
        if (e instanceof ApiError && ![409, 503].includes(e.status)) break;
      }
    }
    if (alive.current && !abort.signal.aborted) {
      setChatRoot(null);
      setError("Connected, but the huddle couldn't be announced in chat.");
    }
  }

  // Tell the server right away, so the huddle closes without waiting for its
  // next check of the room. LiveKit remains the source of truth. The request
  // outlives a page that is closing.
  function reportLeft() {
    if (!connected.current) return;
    connected.current = false;
    void api(`/conversations/${conversationId}/call/left`, {
      ...json("POST"),
      keepalive: true,
    }).catch(() => {});
  }

  function cancelMove() {
    if (!movingRef.current) return;
    withdrawHuddleHandoff(movingRef.current.id);
    setMoving(null);
    setNote(null);
  }

  function leave() {
    alive.current = false;
    controller.current?.abort();
    cancelMove();
    reportLeft();
    setConnection(null);
    onLeave(!!connection);
  }

  // The new window joins the call as the same person, and LiveKit then moves
  // it there: this window stays in the call until that happens.
  function moveToWindow() {
    const local = room.current?.localParticipant;
    if (!local || moving) return;
    const opened = openHuddleWindow(
      `${conversationUrl({ kind, id: conversationId })}/huddle`,
      {
        conversationId,
        microphone: local.isMicrophoneEnabled,
        camera: local.isCameraEnabled,
        screenShare: local.isScreenShareEnabled,
        chat: chatOpen,
      },
    );
    if (!opened)
      return setNote({
        kind: "info",
        text: "Your browser blocked the new window. Allow pop-ups for this site, then try again.",
      });
    setMoving(opened);
    setNote({ kind: "moving", text: "Moving the huddle to a new window…" });
  }

  function toggleChat() {
    setChatOpen((open) => !open);
    setUnread(0);
  }

  const state = notice?.huddleState;
  const others = [...people.keys()].filter((id) => id !== user.id);
  const content = (
    <>
      <header className="huddle-header">
        {connection && <span className="huddle-live" aria-hidden="true" />}
        <h2 id={headingId}>
          {kind === "channel" ? "Huddle in" : "Huddle with"}{" "}
          <span>{kind === "dm" && !others.length ? "yourself" : title}</span>
        </h2>
        {connection && state && !state.endedAt && (
          <span className="huddle-summary">
            {state.activeIds.length}{" "}
            {state.activeIds.length === 1 ? "person" : "people"} ·{" "}
            <HuddleClock startedAt={state.startedAt} />
          </span>
        )}
        {connection && inCall && onMoved && !windowed && (
          <button
            type="button"
            className="huddle-move"
            disabled={!!moving}
            onClick={moveToWindow}
            aria-label="Move to new window"
            title="Move to new window"
          >
            <ExternalLink size={18} />
          </button>
        )}
        <button
          type="button"
          className="huddle-close"
          onClick={leave}
          aria-label={connection ? "Leave huddle" : "Close huddle"}
        >
          <X size={20} />
        </button>
      </header>
      <div className="huddle-notes" role="status">
        {note && (
          <p className="huddle-note">
            {note.kind === "moving" && (
              <LoaderCircle
                className="composer-spin"
                size={16}
                aria-hidden="true"
              />
            )}
            <span>{note.text}</span>
            {note.kind !== "moving" && (
              <button
                type="button"
                aria-label="Dismiss"
                onClick={() => setNote(null)}
              >
                <X size={16} />
              </button>
            )}
          </p>
        )}
      </div>
      {error && (
        <div className="huddle-error" role="alert">
          {error}
          {connection && (
            <button
              type="button"
              onClick={() => {
                cancelMove();
                reportLeft();
                setConnection(null);
                setError("");
              }}
            >
              Back to join screen
            </button>
          )}
        </div>
      )}
      {connection ? (
        <div className="huddle-body">
          {kind === "dm" && (
            <CallStatus state={state} others={others} people={people} />
          )}
          <LiveKitRoom
            token={connection.token}
            serverUrl={connection.url}
            connect={true}
            audio={microphone}
            video={camera}
            data-lk-theme="default"
            className="huddle-room"
            onConnected={() => {
              connected.current = true;
              setInCall(true);
              void announce();
            }}
            onDisconnected={(reason) => {
              controller.current?.abort();
              reportLeft();
              const move = movingRef.current;
              if (
                move &&
                reason === DisconnectReason.DUPLICATE_IDENTITY &&
                alive.current
              ) {
                // The new window joined as this person, so LiveKit moved
                // the call there. Close quietly.
                alive.current = false;
                withdrawHuddleHandoff(move.id);
                onMoved?.(move.window);
                return;
              }
              if (alive.current) {
                cancelMove();
                setConnection(null);
                setError(
                  "You have left the huddle. You can join again when you are ready.",
                );
              }
            }}
            onError={(error) => {
              if (alive.current) setError(`Call connection: ${error.message}`);
            }}
            onMediaDeviceFailure={(_failure, kind) => {
              if (alive.current)
                setError(
                  `Could not access your ${kind === "videoinput" ? "camera" : kind === "audioinput" ? "microphone" : "media device"}. Check browser permissions and device availability. You can still listen, or enable devices using the call controls.`,
                );
            }}
          >
            <HuddleStage people={people} />
            <HuddleControls
              chatOpen={chatOpen}
              unread={unread}
              onChat={toggleChat}
              onLeave={leave}
              onDeviceError={(source) => {
                if (alive.current)
                  setError(
                    `Could not use your ${source}. Check browser permissions and device availability.`,
                  );
              }}
            />
            <RoomAudioRenderer />
            <ConnectionStateToast />
            <CurrentRoom
              room={room}
              onScreenShare={() =>
                setNote((current) =>
                  current?.kind === "screen" ? null : current,
                )
              }
            />
          </LiveKitRoom>
          <aside
            className="huddle-chat"
            hidden={!chatOpen}
            aria-labelledby={chatHeadingId}
          >
            <header className="huddle-chat-heading">
              <MessagesSquare size={19} aria-hidden="true" />
              <h3 id={chatHeadingId}>Huddle chat</h3>
              <button
                type="button"
                className="icon-button"
                aria-label="Close chat"
                onClick={() => setChatOpen(false)}
              >
                <X size={19} />
              </button>
            </header>
            {chatRoot ? (
              <ThreadBody
                key={chatRoot}
                variant="huddle"
                rootId={chatRoot}
                replaceRoot={(id) => {
                  // A deleted notice hands its thread to the earliest reply.
                  setChatRoot(id);
                  setNotice(null);
                }}
                conversationId={conversationId}
                user={user}
                people={people}
                {...chat}
              />
            ) : (
              <p className="loading-messages" role="status">
                {chatRoot === undefined
                  ? "Opening the chat…"
                  : "The chat isn't available for this huddle."}
              </p>
            )}
          </aside>
        </div>
      ) : (
        <div className="huddle-prejoin">
          <div className="huddle-preview">
            <div className="huddle-orbit" aria-hidden="true" />
            <Avatar name={user.name} portrait={user.portrait} size={108} />
            <b>{user.name}</b>
          </div>
          <div
            className="huddle-device-choices"
            role="group"
            aria-label="Devices to enable when joining"
          >
            <button
              type="button"
              disabled={joining}
              aria-pressed={microphone}
              title={
                microphone ? "Join muted" : "Enable microphone when joining"
              }
              onClick={() => setMicrophone((value) => !value)}
            >
              {microphone ? <Mic size={19} /> : <MicOff size={19} />}
              <span>Microphone {microphone ? "on" : "off"}</span>
            </button>
            <button
              type="button"
              disabled={joining}
              aria-pressed={camera}
              title={
                camera ? "Join with camera off" : "Enable camera when joining"
              }
              onClick={() => setCamera((value) => !value)}
            >
              {camera ? <Video size={20} /> : <VideoOff size={20} />}
              <span>Camera {camera ? "on" : "off"}</span>
            </button>
          </div>
          <p id={privacyId} className="huddle-privacy">
            <ShieldCheck size={18} />
            <span>
              Devices stay off unless you enable them. You can share your screen
              after joining.
            </span>
          </p>
          <button
            className="huddle-join"
            type="button"
            disabled={joining}
            onClick={() => void join()}
          >
            {joining ? (
              <LoaderCircle className="composer-spin" size={18} />
            ) : (
              <Headphones size={19} />
            )}
            {joining ? "Connecting…" : "Join huddle"}
          </button>
        </div>
      )}
    </>
  );
  const className = `huddle${windowed ? " huddle-window" : ""}${connection ? " huddle-connected" : ""}${chatOpen ? " huddle-chat-open" : ""}`;
  // A huddle window holds nothing but the huddle.
  if (windowed)
    return (
      <main
        className={className}
        aria-labelledby={headingId}
        aria-describedby={connection ? undefined : privacyId}
      >
        {content}
      </main>
    );
  return (
    <dialog
      ref={dialog}
      className={className}
      aria-labelledby={headingId}
      aria-describedby={connection ? undefined : privacyId}
      onCancel={(event) => {
        // Escape never hangs up; it closes the chat first.
        if (!connection) return leave();
        event.preventDefault();
        setChatOpen(false);
      }}
      onClose={() => {
        // The browser may still close the dialog, for example on a repeated
        // Escape. Leave the call rather than keep it running unseen.
        if (alive.current) leave();
      }}
    >
      {content}
    </dialog>
  );
}

// Keeps the call's LiveKit room at hand for the header, which reads the
// call's state from it when the huddle moves to a new window.
function CurrentRoom({
  room,
  onScreenShare,
}: {
  room: RefObject<Room | null>;
  onScreenShare: () => void;
}) {
  const current = useRoomContext();
  const shared = useEffectEvent((publication: LocalTrackPublication) => {
    if (publication.source === Track.Source.ScreenShare) onScreenShare();
  });
  useEffect(() => {
    room.current = current;
    const published = (publication: LocalTrackPublication) =>
      shared(publication);
    current.on(RoomEvent.LocalTrackPublished, published);
    return () => {
      current.off(RoomEvent.LocalTrackPublished, published);
      if (room.current === current) room.current = null;
    };
  }, [current, room]);
  return null;
}

// The time since the huddle started, ticking on its own.
function HuddleClock({ startedAt }: { startedAt: string }) {
  const now = useNow(1000);
  return <time aria-label="Huddle length">{elapsed(startedAt, now)}</time>;
}

// While nobody else has joined a direct message huddle, say who it is ringing.
function CallStatus({
  state,
  others,
  people,
}: {
  state: HuddleState | undefined;
  others: string[];
  people: People;
}) {
  const now = useNow(1000);
  const status = callStatus(
    state,
    others,
    (id) => people.get(id)?.name ?? "Former member",
    now,
  );
  return status ? (
    <p className="huddle-call-status" role="status">
      {status}
    </p>
  ) : null;
}

const sameTrack = (
  a: TrackReferenceOrPlaceholder,
  b: TrackReferenceOrPlaceholder | undefined,
) =>
  !!b &&
  a.participant.identity === b.participant.identity &&
  a.source === b.source &&
  (isTrackReference(a) ? a.publication.trackSid : undefined) ===
    (isTrackReference(b) ? b.publication.trackSid : undefined);

// LiveKit's conference layout, with Omnichat's tiles: a grid, or a shared
// screen in focus with everyone else beside it.
function HuddleStage({ people }: { people: People }) {
  const tracks = useTracks(
    [
      { source: Track.Source.Camera, withPlaceholder: true },
      { source: Track.Source.ScreenShare, withPlaceholder: false },
    ],
    { updateOnlyOn: [RoomEvent.ActiveSpeakersChanged], onlySubscribed: false },
  );
  const layout = useCreateLayoutContext();
  const screens = tracks
    .filter(isTrackReference)
    .filter((track) => track.publication.source === Track.Source.ScreenShare);
  const focus = usePinnedTracks(layout)?.[0];
  const pinnedScreen = useRef<TrackReference | null>(null);
  useEffect(() => {
    const { dispatch } = layout.pin;
    if (
      screens.some((track) => track.publication.isSubscribed) &&
      !pinnedScreen.current
    ) {
      dispatch?.({ msg: "set_pin", trackReference: screens[0] });
      pinnedScreen.current = screens[0];
    } else if (
      pinnedScreen.current &&
      !screens.some(
        (track) =>
          track.publication.trackSid ===
          pinnedScreen.current?.publication.trackSid,
      )
    ) {
      dispatch?.({ msg: "clear_pin" });
      pinnedScreen.current = null;
    }
    if (focus && !isTrackReference(focus)) {
      const real = tracks.find(
        (track) =>
          track.participant.identity === focus.participant.identity &&
          track.source === focus.source,
      );
      if (real && real !== focus && isTrackReference(real))
        dispatch?.({ msg: "set_pin", trackReference: real });
    }
  }, [
    screens
      .map(
        (track) =>
          `${track.publication.trackSid}_${track.publication.isSubscribed}`,
      )
      .join(),
    focus?.publication?.trackSid,
    tracks,
  ]);
  return (
    <LayoutContextProvider value={layout}>
      <div className="huddle-stage">
        {focus ? (
          <FocusLayoutContainer>
            <CarouselLayout
              tracks={tracks.filter((track) => !sameTrack(track, focus))}
            >
              <HuddleTile people={people} />
            </CarouselLayout>
            <FocusLayout trackRef={focus} className="huddle-tile">
              <TileContent people={people} />
            </FocusLayout>
          </FocusLayoutContainer>
        ) : (
          <GridLayout tracks={tracks}>
            <HuddleTile people={people} />
          </GridLayout>
        )}
      </div>
    </LayoutContextProvider>
  );
}

// A participant's camera, or their Omnichat avatar while it is off.
function HuddleTile({ people }: { people: People }) {
  const track = useTrackRefContext();
  return (
    <ParticipantTile trackRef={track} className="huddle-tile">
      <TileContent people={people} />
    </ParticipantTile>
  );
}

function TileContent({ people }: { people: People }) {
  const track = useTrackRefContext();
  const person = people.get(track.participant.identity);
  const name = person?.name || track.participant.name || "Guest";
  const camera = track.source === Track.Source.Camera;
  return (
    <>
      {isTrackReference(track) &&
        (track.publication.kind === "video" ||
          camera ||
          track.source === Track.Source.ScreenShare) && (
          <VideoTrack trackRef={track} />
        )}
      <div className="lk-participant-placeholder">
        <span className="huddle-tile-avatar">
          <Avatar name={name} portrait={person?.portrait} size={96} />
        </span>
      </div>
      <div className="lk-participant-metadata">
        <div className="lk-participant-metadata-item">
          {camera ? (
            <>
              <TrackMutedIndicator
                trackRef={{
                  participant: track.participant,
                  source: Track.Source.Microphone,
                }}
                show="muted"
              />
              <ParticipantName />
            </>
          ) : (
            <>
              <MonitorUp size={15} aria-hidden="true" />
              <ParticipantName>&apos;s screen</ParticipantName>
            </>
          )}
        </div>
        <ConnectionQualityIndicator className="lk-participant-metadata-item" />
      </div>
      <FocusToggle trackRef={track} />
    </>
  );
}

// One row of equally sized controls; labels give way to icons when narrow.
function HuddleControls({
  chatOpen,
  unread,
  onChat,
  onLeave,
  onDeviceError,
}: {
  chatOpen: boolean;
  unread: number;
  onChat: () => void;
  onLeave: () => void;
  onDeviceError: (device: string) => void;
}) {
  return (
    <div
      className="huddle-controls"
      role="toolbar"
      aria-label="Huddle controls"
    >
      <DeviceControl
        source={Track.Source.Microphone}
        kind="audioinput"
        label="Microphone"
        on={<Mic size={19} />}
        off={<MicOff size={19} />}
        onDeviceError={() => onDeviceError("microphone")}
      />
      <DeviceControl
        source={Track.Source.Camera}
        kind="videoinput"
        label="Camera"
        on={<Video size={19} />}
        off={<VideoOff size={19} />}
        onDeviceError={() => onDeviceError("camera")}
      />
      {!!navigator.mediaDevices?.getDisplayMedia && (
        <ScreenShareControl onDeviceError={() => onDeviceError("screen")} />
      )}
      <button
        type="button"
        className="huddle-control"
        aria-pressed={chatOpen}
        aria-label={unread ? `Chat, ${unread} new` : "Chat"}
        title="Huddle chat"
        onClick={onChat}
      >
        <MessagesSquare size={19} aria-hidden="true" />
        <span className="huddle-control-label">Chat</span>
        {unread > 0 && (
          <b className="huddle-control-badge" aria-hidden="true">
            {unread > 9 ? "9+" : unread}
          </b>
        )}
      </button>
      <button
        type="button"
        className="huddle-control huddle-leave"
        aria-label="Leave"
        title="Leave huddle"
        onClick={onLeave}
      >
        <PhoneOff size={19} aria-hidden="true" />
        <span className="huddle-control-label">Leave</span>
      </button>
      <StartMediaButton className="huddle-control huddle-start-media" />
    </div>
  );
}

function DeviceControl({
  source,
  kind,
  label,
  on,
  off,
  onDeviceError,
}: {
  source: Track.Source.Microphone | Track.Source.Camera;
  kind: MediaDeviceKind;
  label: string;
  on: ReactNode;
  off: ReactNode;
  onDeviceError: () => void;
}) {
  const { buttonProps, enabled } = useTrackToggle({ source, onDeviceError });
  return (
    <div className="huddle-control-group">
      <button
        {...buttonProps}
        type="button"
        className="huddle-control"
        aria-label={label}
        title={`${enabled ? "Turn off" : "Turn on"} ${label.toLowerCase()}`}
      >
        <span aria-hidden="true">{enabled ? on : off}</span>
        <span className="huddle-control-label">{label}</span>
      </button>
      <div className="huddle-device-menu">
        <MediaDeviceMenu
          kind={kind}
          className="huddle-control huddle-control-menu"
          aria-label={`Choose ${label.toLowerCase()}`}
          title={`Choose ${label.toLowerCase()}`}
        >
          <ChevronUp size={16} aria-hidden="true" />
        </MediaDeviceMenu>
      </div>
    </div>
  );
}

function ScreenShareControl({ onDeviceError }: { onDeviceError: () => void }) {
  const { buttonProps, enabled } = useTrackToggle({
    source: Track.Source.ScreenShare,
    captureOptions: { audio: true, selfBrowserSurface: "include" },
    onDeviceError,
  });
  const label = enabled ? "Stop sharing" : "Share screen";
  return (
    <button
      {...buttonProps}
      type="button"
      className="huddle-control"
      aria-label={label}
      title={label}
    >
      {enabled ? (
        <MonitorX size={19} aria-hidden="true" />
      ) : (
        <MonitorUp size={19} aria-hidden="true" />
      )}
      <span className="huddle-control-label">{label}</span>
    </button>
  );
}
