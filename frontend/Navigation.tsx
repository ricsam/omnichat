import { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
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

export type People = ReadonlyMap<string, User>;
export const recipients = (c: Conversation, self: string) =>
  c.memberIds.filter((id) => id !== self);
export function displayName(c: Conversation, people: People, self: string) {
  if (c.kind === "channel") return c.name;
  return (
    recipients(c, self)
      .map((id) => people.get(id)?.name || "Former member")
      .join(", ") || "Just you"
  );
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
  return (
    <Avatar
      name={displayName(conversation, people, self)}
      size={size}
      portrait={ids.length === 1 ? people.get(ids[0])?.portrait : null}
    />
  );
}

export type NavDialog = "admin" | "account" | "channel" | "dm";
export default function Navigation({
  mobile,
  open,
  onOpen,
  onClose,
  workspace,
  user,
  connected,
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
  people: People;
  conversations: Conversation[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onDialog: (action: NavDialog) => void;
}) {
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState({ channel: false, dm: false });
  const search = useRef<HTMLInputElement>(null);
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
                  return (
                    <button
                      key={c.id}
                      title={name}
                      aria-current={c.id === selectedId ? "page" : undefined}
                      className={"nav-link " + kind}
                      onClick={() => {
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
                        <DirectAvatar
                          conversation={c}
                          people={people}
                          self={user.id}
                          size={26}
                        />
                      )}
                      <span>{name}</span>
                      {!c.joined && <small>Join</small>}
                    </button>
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
              {connected ? "Connected" : "Reconnecting…"}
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
