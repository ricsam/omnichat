import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import type {
  Conversation,
  Message,
  PublicConfig,
  RealtimeEvent,
  User,
} from "../shared/types";
import { api, ApiError, errorMessage, json } from "./api";
import Huddle from "./Huddle";
import {
  claimHuddleHandoff,
  forgetHuddleHandoff,
  type HuddleHandoff,
} from "./huddle-window";
import { eventConversation, type MessageEvent } from "./message-state";
import { displayName } from "./Navigation";
import { conversationUrl } from "./routing";
import { Brand, ErrorNotice } from "./ui";
import { useActivity } from "./useActivity";
import { usePreference } from "./usePreference";
import { isWorkspaceAdmin } from "../shared/permissions";
import { workspaceActor, workspaceRole } from "./workspaces";

// The workspace window shows errors about saves, presence and settings.
const ignore = () => {};

// A huddle in a browser window of its own, opened by "Move to new window":
// the huddle, its chat and the live updates they need. Chimes, rings and the
// rest of the workspace stay in the window it came from.
export default function HuddleWindow({
  config,
  user: signedIn,
  conversationId,
  windowId,
  onLogout,
}: {
  config: PublicConfig;
  user: User;
  conversationId: string;
  windowId: string;
  onLogout: () => void;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const [directory, setDirectory] = useState<{
    conversations: Conversation[];
    users: User[];
  }>();
  const [loadError, setLoadError] = useState("");
  // The call's state in the window it moved from: undefined while asking that
  // window, null when there is none, as for a link.
  const [handoff, setHandoff] = useState<HuddleHandoff | null>();
  // Leaving in a window that can't close itself starts over at the join screen.
  const [session, setSession] = useState(0);
  const people = useMemo(
    () => new Map(directory?.users.map((person) => [person.id, person])),
    [directory],
  );
  const user = people.get(signedIn.id) ?? signedIn;
  const { handleActivity, savedIds, toggleSave } = useActivity(user.id, ignore);
  const [enterToSend] = usePreference(user.id, "enterToSend", false);
  const subscribers = useRef(new Set<(event: MessageEvent) => void>());
  const subscribe = useCallback((fn: (event: MessageEvent) => void) => {
    subscribers.current.add(fn);
    return () => {
      subscribers.current.delete(fn);
    };
  }, []);
  const generation = useRef(0);
  const load = useCallback(async () => {
    const current = ++generation.current;
    const [{ conversations }, { users }] = await Promise.all([
      api<{ conversations: Conversation[] }>("/conversations"),
      api<{ users: User[] }>("/users"),
    ]);
    if (current === generation.current) setDirectory({ conversations, users });
  }, []);
  useEffect(() => {
    void load().catch((e) => setLoadError(errorMessage(e)));
  }, [load]);
  useEffect(() => {
    let current = true;
    void claimHuddleHandoff(windowId, conversationId).then((value) => {
      if (current) setHandoff(value);
    });
    return () => {
      current = false;
    };
  }, [windowId, conversationId]);
  useEffect(() => {
    const events = new EventSource("/api/events");
    events.onmessage = (event) => {
      const data: RealtimeEvent = JSON.parse(event.data);
      handleActivity(data);
      if (data.type === "ready" || data.type === "conversations.changed")
        void load().catch(() => {});
      else if (
        ("message" in data || "messageId" in data) &&
        eventConversation(data) === conversationId
      )
        for (const fn of subscribers.current) fn(data);
    };
    events.onerror = () => {
      void api("/me").catch((e) => {
        if (e instanceof ApiError && e.status === 401) onLogout();
      });
    };
    return () => events.close();
  }, [conversationId, handleActivity, load, onLogout]);

  const conversation = directory?.conversations.find(
    (c) =>
      c.id === conversationId &&
      c.joined &&
      location.pathname.toLowerCase().startsWith(conversationUrl(c)),
  );
  const members = useMemo(
    () =>
      new Map(
        [...people].filter(([id]) => conversation?.memberIds.includes(id)),
      ),
    [people, conversation],
  );
  const name = conversation ? displayName(conversation, people, user.id) : "";
  const title = conversation?.kind === "channel" ? `#${name}` : name;
  useEffect(() => {
    if (!title) return;
    const previous = document.title;
    document.title = `Huddle ${conversation?.kind === "channel" ? "in" : "with"} ${title} · Omnichat`;
    return () => {
      document.title = previous;
    };
  }, [conversation?.kind, title]);

  async function togglePin(message: Message) {
    await api(
      `/messages/${message.id}/pin`,
      json(message.pinned ? "DELETE" : "PUT"),
    );
  }
  function leave(connected: boolean) {
    // Joining again starts with devices off.
    forgetHuddleHandoff(windowId);
    setHandoff(null);
    window.close();
    if (window.closed) return;
    // Only a window opened by the app can close itself: rejoin from the join
    // screen, or close the huddle as in the workspace.
    if (connected) setSession((count) => count + 1);
    else if (conversation)
      void navigate(conversationUrl(conversation), { replace: true });
  }

  if (!directory && loadError)
    return (
      <div className="boot-screen">
        <ErrorNotice message={loadError} />
        <button
          className="primary"
          onClick={() => {
            setLoadError("");
            void load().catch((e) => setLoadError(errorMessage(e)));
          }}
        >
          Try again
        </button>
      </div>
    );
  if (!directory || handoff === undefined)
    return (
      <div className="boot-screen">
        <Brand />
        <p>Opening the huddle…</p>
      </div>
    );
  if (!conversation || !config.callsEnabled)
    return (
      <div className="boot-screen huddle-unavailable">
        <h2>This huddle isn't available</h2>
        <p>The link may be incorrect, or you may not have access.</p>
        <Link className="primary" to="/" replace>
          Open the workspace
        </Link>
      </div>
    );
  return (
    <Huddle
      key={session}
      windowed
      conversationId={conversation.id}
      kind={conversation.kind}
      title={title}
      user={user}
      people={members}
      chat={{
        room: conversation,
        config,
        enterToSend,
        subscribe,
        savedIds,
        onSave: toggleSave,
        onPin: togglePin,
        moderator: isWorkspaceAdmin(
          workspaceActor(user, {
            role: workspaceRole(user, conversation.workspaceId) ?? null,
            primaryOwnerId: null,
          }),
        ),
      }}
      autoJoin={!!handoff}
      handoff={handoff ?? undefined}
      onAutoJoined={() => forgetHuddleHandoff(windowId)}
      onLeave={leave}
    />
  );
}
