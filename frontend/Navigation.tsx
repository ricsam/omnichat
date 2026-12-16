import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { conversationUrl } from "./routing";
import {
  ChevronDown,
  Bookmark,
  BellOff,
  FilePenLine,
  SearchCheck,
  Hash,
  LockKeyhole,
  PanelLeft,
  Plus,
  Search,
  Settings,
  X,
} from "lucide-react";
import type { Conversation, User } from "../shared/types";
import { Avatar, Brand, Dialog } from "./ui";
import { readDraft, DRAFT_EVENT } from "./composer-draft";
import { dmTypingLabel } from "./useActivity";

export type People = ReadonlyMap<string, User>;
export const recipients = (c: Conversation, self: string) =>
  c.memberIds.filter((id) => id !== self);
export const isSelfDm = (c: Conversation, self: string) =>
  c.kind === "dm" && recipients(c, self).length === 0;
export function displayName(c: Conversation, people: People, self: string) {
  if (c.kind === "channel") return c.name;
  const others = recipients(c, self);
  if (!others.length) {
    const me = people.get(self);
    return me ? `${me.name} (you)` : "Just you";
  }
  return others.map((id) => people.get(id)?.name || "Former member").join(", ");
}
export function DirectAvatar({
  conversation,
  people,
  self,
  size,
}: {
  conversation: Conversation;
  people: People;
  self: string;
  size: number;
}) {
  const ids = recipients(conversation, self);
  const person =
    ids.length === 1
      ? people.get(ids[0])
      : ids.length === 0
        ? people.get(self)
        : undefined;
  return (
    <Avatar
      name={person?.name ?? displayName(conversation, people, self)}
      size={size}
      portrait={person?.portrait ?? null}
    />
  );
}

export type NavDialog =
  "admin" | "account" | "channel" | "dm" | "search" | "saved";
export default function Navigation({
  mobile,
  open,
  onOpen,
  onClose,
  workspace,
  user,
  connected,
  online,
  typing,
  paused,
  people,
  conversations,
  selectedId,
  onSelect,
  onDialog,
}: {
  mobile: boolean;
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  workspace: string;
  user: User;
  connected: boolean;
  online: ReadonlySet<string>;
  typing: ReadonlyMap<string, number>;
  paused: boolean;
  people: People;
  conversations: Conversation[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onDialog: (action: NavDialog) => void;
}) {
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState({ channel: false, dm: false });
  const search = useRef<HTMLInputElement>(null);
  const [, setDraftRevision] = useState(0);
  useEffect(() => {
    const sync = () => setDraftRevision((n) => n + 1);
    window.addEventListener(DRAFT_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(DRAFT_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (
        event.key !== "/" ||
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.isComposing
      )
        return;
      if (
        event.target instanceof HTMLElement &&
        (event.target.isContentEditable ||
          event.target.closest(
            "input, textarea, select, dialog:not(.nav-drawer)",
          ))
      )
        return;
      event.preventDefault();
      onOpen();
      requestAnimationFrame(() => search.current?.focus());
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [onOpen]);
  if (!open) return null;
  const filter = query.trim().toLowerCase();
  const visible = conversations.filter((c) =>
    displayName(c, people, user.id).toLowerCase().includes(filter),
  );
  const content = (
    <nav className="nav" aria-label="Conversations">
      <div className="nav-brand">
        <Brand />
        <button
          className="icon-button"
          aria-label={mobile ? "Close navigation" : "Collapse navigation"}
          onClick={onClose}
        >
          {mobile ? <X size={21} /> : <PanelLeft size={19} />}
        </button>
      </div>
      <div className="nav-scroll">
        {user.role === "admin" ? (
          <button
            className="workspace-name"
            title="Workspace administration"
            aria-label="Workspace administration"
            onClick={() => onDialog("admin")}
          >
            <span>{workspace}</span>
            <ChevronDown size={16} />
          </button>
        ) : (
          <div className="workspace-name">
            <span>{workspace}</span>
          </div>
        )}
        <div className="find">
          <Search size={17} />
          <input
            ref={search}
            aria-label="Find a conversation"
            placeholder="Find a conversation"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) {
                event.preventDefault();
                setQuery("");
              }
              if (event.key === "Enter" && visible.length) {
                onSelect(visible[0].id);
                setQuery("");
              }
            }}
          />
          {query ? (
            <button
              aria-label="Clear filter"
              onClick={() => {
                setQuery("");
                search.current?.focus();
              }}
            >
              <X size={16} />
            </button>
          ) : (
            <kbd>/</kbd>
          )}
        </div>
        {!filter && (
          <div className="nav-library">
            <button onClick={() => onDialog("search")}>
              <SearchCheck size={17} />
              Search messages
            </button>
            <button onClick={() => onDialog("saved")}>
              <Bookmark size={17} />
              Saved messages
            </button>
          </div>
        )}
        {filter && !visible.length && (
          <div className="no-results">
            <p>No conversations found</p>
            <button className="text-button" onClick={() => setQuery("")}>
              Clear filter
            </button>
          </div>
        )}
        {(["channel", "dm"] as const).map((kind) => {
          const channel = kind === "channel";
          const group = visible.filter((c) => c.kind === kind);
          if (filter && !group.length) return null;
          const expanded = Boolean(filter) || !collapsed[kind];
          const action = channel ? "Create channel" : "New direct message";
          return (
            <section key={kind}>
              <div className="nav-group">
                <button
                  aria-expanded={expanded}
                  disabled={Boolean(filter)}
                  onClick={() =>
                    setCollapsed({ ...collapsed, [kind]: !collapsed[kind] })
                  }
                >
                  <ChevronDown size={15} />
                  {channel ? "Channels" : "Direct messages"}
                </button>
                <button
                  className="icon-button"
                  aria-label={action}
                  title={action}
                  onClick={() => {
                    setQuery("");
                    setCollapsed({ ...collapsed, [kind]: false });
                    onDialog(kind);
                  }}
                >
                  <Plus size={18} />
                </button>
              </div>
              {expanded &&
                group.map((c) => {
                  const name = displayName(c, people, user.id);
                  const others = recipients(c, user.id);
                  const active =
                    !channel &&
                    (others.length
                      ? others.some((id) => online.has(id))
                      : online.has(user.id));
                  const dmTyping = channel
                    ? ""
                    : dmTypingLabel(typing, c, people, user.id);
                  const descriptions = [
                    c.unreadCount
                      ? `${c.unreadCount} unread, ${c.mentionCount} mentions`
                      : "",
                    dmTyping,
                  ].filter(Boolean);
                  return (
                    <Link
                      to={conversationUrl(c)}
                      key={c.id}
                      title={dmTyping ? `${name} — ${dmTyping}` : name}
                      aria-label={c.joined ? name : `${name} Join`}
                      aria-description={
                        descriptions.length
                          ? descriptions.join(", ")
                          : undefined
                      }
                      data-unread={c.unreadCount > 0}
                      aria-current={c.id === selectedId ? "page" : undefined}
                      className={"nav-link " + kind}
                      onClick={(event) => {
                        if (
                          event.metaKey ||
                          event.ctrlKey ||
                          event.shiftKey ||
                          event.altKey ||
                          event.button !== 0
                        )
                          return;
                        event.preventDefault();
                        setQuery("");
                        onSelect(c.id);
                      }}
                    >
                      {channel ? (
                        c.private ? (
                          <LockKeyhole size={16} />
                        ) : (
                          <Hash size={18} />
                        )
                      ) : (
                        <div className="presence-avatar">
                          <DirectAvatar
                            conversation={c}
                            people={people}
                            self={user.id}
                            size={26}
                          />
                          <i
                            title={active ? "Online" : "Offline"}
                            className={active ? "online" : ""}
                          />
                        </div>
                      )}
                      <span>{name}</span>
                      {c.joined && (
                        <div className="nav-badges">
                          {c.id !== selectedId &&
                            readDraft(`${user.id}.${c.id}`) && (
                              <FilePenLine size={14} aria-label="Draft" />
                            )}
                          {c.muted && <BellOff size={14} aria-label="Muted" />}
                          {dmTyping && (
                            <span
                              className="nav-typing"
                              role="img"
                              title={dmTyping}
                              aria-label={dmTyping}
                            >
                              <i aria-hidden="true" />
                              <i aria-hidden="true" />
                              <i aria-hidden="true" />
                            </span>
                          )}
                          {c.mentionCount > 0 && (
                            <b className="mention-count">@{c.mentionCount}</b>
                          )}
                          {c.unreadCount > 0 && (
                            <b className="unread-count">{c.unreadCount}</b>
                          )}
                        </div>
                      )}
                      {!c.joined && <small>Join</small>}
                    </Link>
                  );
                })}
              {expanded && !group.length && (
                <span className="nav-hint">
                  {channel ? "No channels yet" : "No direct messages yet"}
                </span>
              )}
            </section>
          );
        })}
      </div>
      <div className="profile">
        <button
          className="profile-settings"
          aria-label="Settings"
          title="Settings"
          onClick={() => onDialog("account")}
        >
          <Avatar name={user.name} portrait={user.portrait} size={38} />
          <span className="self">
            <strong>{user.name}</strong>
            <span
              role="status"
              className={`connection ${connected ? "connected" : ""}`}
            >
              {connected
                ? paused
                  ? "Do not disturb"
                  : "Connected"
                : "Reconnecting…"}
            </span>
          </span>
          <Settings size={19} />
        </button>
      </div>
    </nav>
  );
  return mobile ? (
    <Dialog label="Navigation" className="drawer nav-drawer" onClose={onClose}>
      {content}
    </Dialog>
  ) : (
    content
  );
}
