import { useId, useLayoutEffect, useRef, useState } from "react";
import { LiveKitRoom, VideoConference } from "@livekit/components-react";
import "@livekit/components-styles";
import {
  Headphones,
  Mic,
  MicOff,
  Video,
  VideoOff,
  X,
  LoaderCircle,
  ShieldCheck,
} from "lucide-react";
import type { User } from "../shared/types";
import { Avatar } from "./ui";
import { api, ApiError } from "./api";

interface HuddleProps {
  conversationId: string;
  title: string;
  user: User;
  onLeave: () => void;
}
interface Connection {
  token: string;
  url: string;
  room: string;
}

export default function Huddle(props: HuddleProps) {
  return <HuddleSession key={props.conversationId} {...props} />;
}

function HuddleSession({ conversationId, title, user, onLeave }: HuddleProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  const privacyId = useId();
  const [microphone, setMicrophone] = useState(false);
  const [camera, setCamera] = useState(false);
  const [joining, setJoining] = useState(false);
  const [connection, setConnection] = useState<Connection | null>(null);
  const [error, setError] = useState("");
  const busy = useRef(false);
  const alive = useRef(true);
  const controller = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const modal = dialog.current!;
    alive.current = true;
    modal.showModal();
    return () => {
      modal.close();
      alive.current = false;
      controller.current?.abort();
    };
  }, []);

  async function join() {
    if (busy.current) return;
    busy.current = true;
    setJoining(true);
    setError("");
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
        await api(`/conversations/${conversationId}/call/connected`, {
          method: "POST",
          signal: abort.signal,
        });
        return;
      } catch (e) {
        if (e instanceof ApiError && ![409, 503].includes(e.status)) break;
      }
    }
    if (alive.current && !abort.signal.aborted)
      setError("Connected, but the huddle couldn't be announced in chat.");
  }

  function leave() {
    alive.current = false;
    controller.current?.abort();
    setConnection(null);
    onLeave();
  }

  return (
    <dialog
      ref={dialog}
      className={`huddle${connection ? " huddle-connected" : ""}`}
      aria-labelledby={headingId}
      aria-describedby={connection ? undefined : privacyId}
      onCancel={leave}
    >
      <header className="huddle-header">
        <h2 id={headingId}>
          {title.startsWith("#") ? "Huddle in" : "Huddle with"}{" "}
          <span>{title}</span>
        </h2>
        <button
          type="button"
          className="huddle-close"
          onClick={leave}
          aria-label={connection ? "Leave huddle" : "Close huddle"}
        >
          <X size={20} />
        </button>
      </header>
      {error && (
        <div className="huddle-error" role="alert">
          {error}
          {connection && (
            <button
              type="button"
              onClick={() => {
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
        <LiveKitRoom
          token={connection.token}
          serverUrl={connection.url}
          connect={true}
          audio={microphone}
          video={camera}
          data-lk-theme="default"
          className="huddle-room"
          onConnected={() => void announce()}
          onDisconnected={() => {
            controller.current?.abort();
            if (alive.current) {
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
          <VideoConference />
        </LiveKitRoom>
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
    </dialog>
  );
}
