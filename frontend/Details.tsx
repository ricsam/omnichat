import {
  Bell,
  BellOff,
  Pin,
  ChevronDown,
  Globe,
  LockKeyhole,
  LogOut,
  Settings2,
  UserPlus,
  X,
} from "lucide-react";
import type { ChannelAbilities } from "../shared/permissions";
import type { Conversation, Message, User } from "../shared/types";
import { Avatar } from "./ui";
import { FileCard } from "./Attachments";
import type { People } from "./Navigation";
import SidePanel from "./SidePanel";
import { longDate } from "./workspaces";

type MembersProps = {
  conversation: Conversation;
  people: People;
  self: User;
  online: ReadonlySet<string>;
};
function Members({ conversation, people, self, online }: MembersProps) {
  const ids = [...conversation.memberIds].sort((a, b) =>
    a === self.id
      ? -1
      : b === self.id
        ? 1
        : (people.get(a)?.name || "").localeCompare(people.get(b)?.name || ""),
  );
  return (
    <div className="member-list">
      {ids.map((id) => {
        const person = people.get(id);
        const name = person?.name || "Former member";
        return (
          <div className="member" key={id}>
            <div className="presence-avatar">
              <Avatar name={name} portrait={person?.portrait} size={30} />
              <i
                role="img"
                title={online.has(id) ? "Online" : "Offline"}
                aria-label={`${name} is ${online.has(id) ? "online" : "offline"}`}
                className={online.has(id) ? "online" : ""}
              />
            </div>
            <span title={name}>{name}</span>
            {id === self.id && <small>(you)</small>}
            {conversation.managerIds.includes(id) && (
              <small className="role">Channel manager</small>
            )}
          </div>
        );
      })}
    </div>
  );
}
export function Details({
  messages,
  abilities: can,
  onPins,
  onMute,
  onSettings,
  onAddPeople,
  onLeave,
  onClose,
  ...props
}: MembersProps & {
  messages: Message[];
  abilities: ChannelAbilities;
  onPins: () => void;
  onMute: () => void;
  onSettings: () => void;
  onAddPeople: () => void;
  onLeave: () => void;
  onClose: () => void;
}) {
  const { conversation: c, people } = props;
  const channel = c.kind === "channel";
  const title = channel ? "Channel details" : "Conversation details";
  const creator = c.createdBy ? people.get(c.createdBy)?.name : undefined;
  // Only summarize this conversation's loaded history. Never expose a previous
  // selection's files while the next page is being fetched.
  const recent = messages
    .slice()
    .reverse()
    .flatMap((message) =>
      message.attachments.map((file) => ({
        file,
        by: people.get(message.author.id)?.name || message.author.name,
      })),
    )
    .slice(0, 6);
  return (
    <SidePanel
      label={title}
      name="details"
      userId={props.self.id}
      className="details-panel"
      sheetClassName="drawer detail-drawer"
      onClose={onClose}
    >
      <div className="details">
        <div className="detail-top">
          <h2>{title}</h2>
          <button
            className="icon-button"
            aria-label="Close details"
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </div>
        <div className="about">
          <h3>About</h3>
          {(c.archived || c.defaultChannel) && (
            <div className="detail-badges">
              {c.archived && <span className="title-badge">Archived</span>}
              {c.defaultChannel && (
                <span className="title-badge">Default channel</span>
              )}
            </div>
          )}
          {c.topic && <p className="detail-topic">{c.topic}</p>}
          {c.description && <p>{c.description}</p>}
          <div className="visibility">
            {c.private ? <LockKeyhole size={15} /> : <Globe size={15} />}
            {!channel
              ? c.memberIds.length === 1
                ? "Only visible to you"
                : "Private conversation"
              : c.private
                ? "Private channel"
                : "Public channel"}
          </div>
          {creator && (
            <p className="detail-created">
              Created by {creator} on {longDate(c.createdAt)}
            </p>
          )}
          <div className="detail-controls">
            <button onClick={onPins}>
              <Pin size={16} />
              Pinned messages
            </button>
            <button onClick={onMute} aria-pressed={c.muted}>
              {c.muted ? <Bell size={16} /> : <BellOff size={16} />}
              {c.muted ? "Unmute" : "Mute"}{" "}
              {channel ? "channel" : "conversation"}
            </button>
            {channel && (
              <button onClick={onSettings}>
                <Settings2 size={16} />
                Channel settings
              </button>
            )}
            {can.addMembers && (
              <button onClick={onAddPeople}>
                <UserPlus size={16} />
                Add people
              </button>
            )}
            {can.leave && (
              <button onClick={onLeave}>
                <LogOut size={16} />
                Leave channel
              </button>
            )}
          </div>
        </div>
        <details open>
          <summary>
            Members <span>{c.memberIds.length}</span>
            <ChevronDown size={16} />
          </summary>
          <Members {...props} />
        </details>
        <details open>
          <summary title="From loaded messages">
            Recent files
            <ChevronDown size={16} />
          </summary>
          {recent.length ? (
            recent.map(({ file, by }) => (
              <FileCard key={file.id} file={file} by={by} />
            ))
          ) : (
            <p className="muted">No files in the loaded messages.</p>
          )}
        </details>
      </div>
    </SidePanel>
  );
}
