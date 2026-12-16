import { useId, useState } from "react";
import { Archive, Hash, LockKeyhole, Plus, Search } from "lucide-react";
import { canCreateChannel } from "../shared/permissions";
import type { Conversation, User, Workspace } from "../shared/types";
import { api, errorMessage, json } from "./api";
import { ErrorNotice, Modal } from "./ui";
import { abilitiesFor, browseChannels, workspaceActor } from "./workspaces";

// Every channel of the workspace the person can see, to find, preview, join
// and leave them, as Slack's channel browser does.
export default function ChannelBrowser({
  workspace,
  conversations,
  user,
  onClose,
  onOpen,
  onCreate,
  onChanged,
}: {
  workspace: Workspace;
  conversations: Conversation[];
  user: User;
  onClose: () => void;
  onOpen: (conversation: Conversation) => void;
  onCreate: () => void;
  onChanged: () => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [archived, setArchived] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const id = useId();
  const actor = workspaceActor(user, workspace);
  const channels = browseChannels(conversations, workspace.id, query, archived);
  async function change(path: string) {
    setBusy(true);
    setError("");
    try {
      await api(path, json("POST"));
      await onChanged();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      wide
      title="Browse channels"
      subtitle={workspace.name}
      onClose={onClose}
    >
      <div className="browser-controls">
        <div className="library-search">
          <Search size={18} aria-hidden />
          <input
            type="search"
            autoFocus
            placeholder="Search channels"
            aria-label="Search channels"
            autoComplete="off"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              // Clear the search before Escape closes the dialog.
              if (event.key === "Escape" && query) {
                event.preventDefault();
                setQuery("");
              }
            }}
          />
        </div>
        {canCreateChannel(actor, workspace) && (
          <button className="primary small" onClick={onCreate}>
            <Plus size={17} /> Create channel
          </button>
        )}
      </div>
      <label className="checkbox-label browser-archived">
        <input
          type="checkbox"
          checked={archived}
          onChange={(event) => setArchived(event.target.checked)}
        />
        Show archived channels
      </label>
      <ErrorNotice message={error} />
      <p className="sr-only" role="status">
        {channels.length} {channels.length === 1 ? "channel" : "channels"}
      </p>
      <ul className="channel-list" aria-label="Channels">
        {channels.map((c) => {
          const can = abilitiesFor(actor, c, workspace);
          const about = c.topic || c.description;
          const members = c.memberIds.length;
          return (
            <li key={c.id} className="channel-row">
              <button
                className="channel-open"
                aria-label={`#${c.name}`}
                aria-describedby={`${id}-${c.id}`}
                onClick={() => onOpen(c)}
              >
                <span className="channel-icon" aria-hidden="true">
                  {c.archived ? (
                    <Archive size={18} />
                  ) : c.private ? (
                    <LockKeyhole size={17} />
                  ) : (
                    <Hash size={19} />
                  )}
                </span>
                <span className="channel-copy">
                  <span className="channel-title">
                    <strong>{c.name}</strong>
                  </span>
                  <span className="channel-meta" id={`${id}-${c.id}`}>
                    {c.joined && (
                      <span className="admin-badge enabled">Joined</span>
                    )}
                    {c.archived && (
                      <span className="admin-badge">Archived</span>
                    )}
                    {c.private && <span className="admin-badge">Private</span>}
                    {about && <span className="channel-about">{about}</span>}
                    <span>
                      {members} {members === 1 ? "member" : "members"}
                    </span>
                  </span>
                </span>
              </button>
              {can.join && (
                <button
                  className="secondary small"
                  disabled={busy}
                  aria-label={`Join #${c.name}`}
                  onClick={() => void change(`/conversations/${c.id}/join`)}
                >
                  Join
                </button>
              )}
              {can.leave && (
                <button
                  className="text-button"
                  disabled={busy}
                  aria-label={`Leave #${c.name}`}
                  onClick={() => {
                    if (
                      !c.private ||
                      window.confirm(
                        `Leave #${c.name}? It's private: you'll need a new invitation to come back.`,
                      )
                    )
                      void change(`/conversations/${c.id}/leave`);
                  }}
                >
                  Leave
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {!channels.length && (
        <div className="library-state muted browser-empty">
          <Hash size={24} aria-hidden />
          {query.trim()
            ? `No channels match “${query.trim()}”.`
            : archived
              ? "No channels yet."
              : "No open channels yet."}
        </div>
      )}
    </Modal>
  );
}
