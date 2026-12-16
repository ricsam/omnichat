import {
  Bell,
  BellOff,
  Pin,
  ChevronDown,
  Globe,
  LockKeyhole,
  X,
} from "lucide-react";
import type { Conversation, Message, User } from "../shared/types";
import { Avatar, Modal } from "./ui";
import { FileCard } from "./Attachments";
import type { People } from "./Navigation";
import SidePanel from "./SidePanel";

type MembersProps = {
  conversation: Conversation;
  people: People;
  self: User;
  online: ReadonlySet<string>;
};
function Members({
  conversation,
  people,
  self,
  online,
  roles,
}: { roles?: boolean } & MembersProps) {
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
            {roles && (
              <small className="role">
                {person?.role || "Inactive account"}
              </small>
            )}
          </div>
        );
      })}
    </div>
  );
}
export function MembersDialog({
  onClose,
  ...props
}: MembersProps & { onClose: () => void }) {
  return (
    <Modal title="Conversation members" onClose={onClose}>
      <Members {...props} roles />
    </Modal>
  );
}
export function Details({
  messages,
  onPins,
  onMute,
  onClose,
  ...props
}: MembersProps & {
  messages: Message[];
  onPins: () => void;
  onMute: () => void;
  onClose: () => void;
}) {
  const { conversation: c, people } = props;
  const title = c.kind === "dm" ? "Conversation details" : "Channel details";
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
          {c.description && <p>{c.description}</p>}
          <div className="visibility">
            {c.private ? <LockKeyhole size={15} /> : <Globe size={15} />}
            {c.kind === "dm"
              ? c.memberIds.length === 1
                ? "Only visible to you"
                : "Private conversation"
              : c.private
                ? "Private channel"
                : "Public channel"}
          </div>
          <div className="detail-controls">
            <button onClick={onPins}>
              <Pin size={16} />
              Pinned messages
            </button>
            <button onClick={onMute} aria-pressed={c.muted}>
              {c.muted ? <Bell size={16} /> : <BellOff size={16} />}
              {c.muted ? "Unmute" : "Mute"}{" "}
              {c.kind === "dm" ? "conversation" : "channel"}
            </button>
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
