import {
  Hash,
  LockKeyhole,
  Menu,
  PanelLeft,
  Users,
  Headphones,
  PanelRight,
} from "lucide-react";
import type { Conversation } from "../shared/types";
import { DirectAvatar, type People } from "./Navigation";
import { Avatar } from "./ui";

export default function ChatHeader({
  mobile,
  navOpen,
  openNav,
  conversation: c,
  title,
  people,
  self,
  openMembers,
  callsEnabled,
  joinCall,
  huddleWindow,
  liveHuddle,
  detailsOpen,
  toggleDetails,
}: {
  mobile: boolean;
  navOpen: boolean;
  openNav: () => void;
  conversation?: Conversation;
  title: string;
  people: People;
  self: string;
  openMembers: () => void;
  callsEnabled: boolean;
  joinCall: () => void;
  // This conversation's huddle runs in a window of its own: the button shows it.
  huddleWindow?: boolean;
  // Someone is in a huddle here right now.
  liveHuddle: boolean;
  detailsOpen: boolean;
  toggleDetails: () => void;
}) {
  const dm = c?.kind === "dm";
  const count = c?.memberIds.length ?? 0;
  // A channel's topic is what's happening now; its purpose stands in.
  const topic = c && !dm ? c.topic || c.description : "";
  const reason = c?.archived
    ? "This channel is archived"
    : !c?.joined
      ? "Join this channel to use huddles"
      : !callsEnabled
        ? "An administrator must configure LiveKit to enable huddles"
        : "";
  const join = liveHuddle && !reason && !huddleWindow;
  return (
    <header className="chat-header">
      {(mobile || !navOpen) && (
        <button
          className="icon-button"
          aria-label="Open navigation"
          onClick={openNav}
        >
          {mobile ? <Menu size={22} /> : <PanelLeft size={19} />}
        </button>
      )}
      <div className={`chat-title ${dm ? "with-avatar" : ""}`}>
        {dm ? (
          <DirectAvatar
            conversation={c}
            people={people}
            self={self}
            size={38}
          />
        ) : null}
        <div className="chat-name">
          <div className="chat-heading">
            <h1 title={title}>
              {c &&
                !dm &&
                (c.private ? <LockKeyhole size={21} /> : <Hash size={24} />)}
              <span>{title}</span>
            </h1>
            {c?.archived && <span className="title-badge">Archived</span>}
          </div>
          {dm && (
            <p>
              <LockKeyhole size={12} />
              {count > 2
                ? "Group message"
                : count === 1
                  ? "Only visible to you"
                  : "Direct message"}
            </p>
          )}
        </div>
        {topic && (
          <p className="topic" title={topic}>
            {topic}
          </p>
        )}
      </div>
      {c?.joined && (!dm || count > 2) && (
        <>
          <button
            className="participants"
            aria-label={`Conversation members, ${count}`}
            title="Conversation members"
            onClick={openMembers}
          >
            {mobile ? (
              <>
                <Users size={17} />
                {count}
              </>
            ) : (
              <>
                {c.memberIds.slice(0, 3).map((id) => (
                  <Avatar
                    key={id}
                    name={people.get(id)?.name || "Former member"}
                    portrait={people.get(id)?.portrait}
                    size={32}
                  />
                ))}
                {count > 3 && <span>+{count - 3}</span>}
              </>
            )}
          </button>
          <span className="top-separator" />
        </>
      )}
      {c && (
        <div
          className="call-action"
          tabIndex={reason ? 0 : undefined}
          aria-label={reason || undefined}
        >
          <button
            className={`huddle-button${liveHuddle && !reason ? " live" : ""}`}
            disabled={!!reason}
            title={
              reason ||
              (huddleWindow
                ? "Show the huddle window"
                : liveHuddle
                  ? "Join the huddle in progress"
                  : "Join a voice or video huddle")
            }
            aria-label={join ? "Join huddle" : "Huddle"}
            onClick={joinCall}
          >
            <Headphones size={18} />
            <span>{join ? "Join huddle" : "Huddle"}</span>
          </button>
          {reason && (
            <span className="unavailable" role="tooltip">
              {reason}
            </span>
          )}
        </div>
      )}
      {c?.joined && (
        <button
          className="icon-button details-toggle"
          aria-label={dm ? "Conversation details" : "Channel details"}
          aria-expanded={detailsOpen}
          onClick={toggleDetails}
          title="Toggle details"
        >
          <PanelRight size={20} />
        </button>
      )}
    </header>
  );
}
