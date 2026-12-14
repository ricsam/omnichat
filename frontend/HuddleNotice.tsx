import { Headphones, MessagesSquare } from "lucide-react";
import type { Message, User } from "../shared/types";
import type { People } from "./Navigation";
import { Avatar } from "./ui";
import { huddleLength, nameList } from "./huddle-state";
import "./huddle-notice.css";

// The chat notice for a huddle: live while anyone is in it, then a record of
// who joined and for how long. Its thread holds the huddle chat.
export default function HuddleNotice({
  message,
  people,
  user,
  onJoin,
  onChat,
}: {
  message: Message;
  people: People;
  user: User;
  onJoin?: () => void;
  onChat?: () => void;
}) {
  const state = message.huddleState;
  const live = state?.endedAt === null;
  const name = (id: string) => people.get(id)?.name ?? "Former member";
  const ids = !state ? [] : live ? state.activeIds : state.participantIds;
  const length = state && huddleLength(state);
  const count = message.replyCount;
  const joined = live && state.activeIds.includes(user.id);
  // An ended huddle offers its chat only if anything was said in it.
  const chat = onChat && (live || count > 0);
  return (
    <div
      className={`huddle-card${live ? " live" : ""}`}
      role="group"
      aria-label={live ? "Huddle in progress" : "Huddle ended"}
    >
      <span className="huddle-card-icon" aria-hidden="true">
        <Headphones size={20} />
      </span>
      <div className="huddle-card-text">
        <strong>
          {!state
            ? message.markdown
            : live
              ? "Huddle in progress"
              : "Huddle ended"}
        </strong>
        {state && (
          <span className="huddle-card-meta">
            {[
              length && `Lasted ${length}`,
              ids.length > 0 &&
                (live
                  ? `${nameList(ids, name, user.id)} ${ids.length === 1 && ids[0] !== user.id ? "is" : "are"} in the huddle`
                  : nameList(ids, name, user.id)),
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        )}
        {state && state.declinedIds.length > 0 && (
          <span className="huddle-card-declined">
            {nameList(state.declinedIds, name, user.id)} declined
          </span>
        )}
      </div>
      {ids.length > 0 && (
        <span className="huddle-card-people" aria-hidden="true">
          {ids.slice(0, 4).map((id) => (
            <Avatar
              key={id}
              name={name(id)}
              portrait={people.get(id)?.portrait}
              size={28}
            />
          ))}
          {ids.length > 4 && <span>+{ids.length - 4}</span>}
        </span>
      )}
      {((live && onJoin && !joined) || chat) && (
        <div className="huddle-card-actions">
          {live && onJoin && !joined && (
            <button className="primary small" onClick={onJoin}>
              <Headphones size={16} />
              Join
            </button>
          )}
          {chat && (
            <button className="secondary small" onClick={onChat}>
              <MessagesSquare size={16} />
              {count > 0
                ? `${count} ${count === 1 ? "message" : "messages"}`
                : "Chat"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
