import { useEffect, useRef, useState, type FormEvent } from "react";
import { LockKeyhole, Search, X } from "lucide-react";
import type { Conversation, User } from "../shared/types";
import { api, json, errorMessage } from "./api";
import { findPeople } from "./search";
import { Avatar, Modal, ErrorNotice } from "./ui";
export default function CreateConversation({
  kind,
  users,
  self,
  onClose,
  onCreated,
}: {
  kind: "channel" | "dm";
  users: User[];
  self: string;
  onClose: () => void;
  onCreated: (c: Conversation) => Promise<void>;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [privateChannel, setPrivate] = useState(false);
  const [members, setMembers] = useState<string[]>([]);
  const options =
    kind === "dm"
      ? [
          ...users.filter((u) => u.id === self),
          ...users.filter((u) => u.id !== self),
        ]
      : users.filter((u) => u.id !== self);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    try {
      const result = await api<{ conversation: Conversation }>(
        kind === "dm" ? "/dms" : "/conversations",
        json(
          "POST",
          kind === "dm"
            ? { userIds: members }
            : {
                name: form.get("name"),
                description: form.get("description"),
                private: privateChannel,
                memberIds: members,
              },
        ),
      );
      await onCreated(result.conversation);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title={kind === "channel" ? "Create a channel" : "Start a conversation"}
      onClose={onClose}
    >
      <p className="muted">
        {kind === "channel"
          ? "Give your project, topic, or team a place to come together."
          : "Pick yourself for private notes, one person for a DM, or a few for a group conversation."}
      </p>
      <form onSubmit={submit}>
        <ErrorNotice message={error} />
        {kind === "channel" && (
          <>
            <label>
              Channel name
              <input
                name="name"
                required
                maxLength={64}
                pattern="[a-z0-9][a-z0-9\-]*"
                placeholder="e.g. design-studio"
              />
              <span className="field-help">
                Lowercase letters, numbers, and hyphens.
              </span>
            </label>
            <label>
              Description <span className="muted">(optional)</span>
              <input
                name="description"
                maxLength={300}
                placeholder="What's this channel for?"
              />
            </label>
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={privateChannel}
                onChange={(e) => setPrivate(e.target.checked)}
              />
              <LockKeyhole size={16} /> Make private
            </label>
          </>
        )}
        {(kind === "dm" || privateChannel) && (
          <PeoplePicker
            legend={kind === "dm" ? "To" : "Invite people"}
            people={options}
            self={self}
            selected={members}
            onChange={setMembers}
            autoFocus={kind === "dm"}
          />
        )}
        <div className="form-actions">
          <button className="secondary" type="button" onClick={onClose}>
            Cancel
          </button>
          <button
            className="primary"
            disabled={busy || (kind === "dm" && !members.length)}
          >
            {busy
              ? "Creating…"
              : kind === "channel"
                ? "Create channel"
                : "Start conversation"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// The people to pick from (for a DM, yourself first, for notes to yourself),
// narrowed by name or email. The people already picked stay listed above the
// search while it hides them.
function PeoplePicker({
  legend,
  people,
  self,
  selected,
  onChange,
  autoFocus,
}: {
  legend: string;
  people: User[];
  self: string;
  selected: string[];
  onChange: (ids: string[]) => void;
  autoFocus: boolean;
}) {
  const label = (u: User) => (u.id === self ? `${u.name} (you)` : u.name);
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  // Start typing a name right away. The dialog opens after this mounts, so
  // wait a frame for it to take focus first.
  useEffect(() => {
    if (!autoFocus) return;
    const frame = requestAnimationFrame(() => search.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [autoFocus]);
  const matches = findPeople(people, query);
  const chosen = selected.flatMap((id) => people.filter((u) => u.id === id));
  const toggle = (id: string, on: boolean) =>
    onChange(
      on
        ? [...selected.filter((other) => other !== id), id]
        : selected.filter((other) => other !== id),
    );
  return (
    <fieldset className="member-picker">
      <legend>{legend}</legend>
      {chosen.length > 0 && (
        <ul className="member-chips" aria-label="Selected people">
          {chosen.map((u) => (
            <li key={u.id}>
              <Avatar name={u.name} portrait={u.portrait} size={22} />
              <span>{label(u)}</span>
              <button
                type="button"
                aria-label={`Remove ${u.name}`}
                title={`Remove ${u.name}`}
                onClick={() => toggle(u.id, false)}
              >
                <X size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {people.length > 0 && (
        <div className="member-search">
          <Search size={16} aria-hidden="true" />
          <input
            ref={search}
            type="search"
            aria-label="Search people"
            placeholder="Search by name or email"
            autoComplete="off"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || !query.trim()) return;
              if (event.key === "Enter") {
                // Pick the best match instead of submitting the form.
                event.preventDefault();
                const next = matches.find((u) => !selected.includes(u.id));
                if (next) toggle(next.id, true);
                setQuery("");
              } else if (event.key === "Escape") {
                // Clear the search before Escape closes the dialog.
                event.preventDefault();
                setQuery("");
              }
            }}
          />
        </div>
      )}
      <div className="member-options">
        {matches.map((u) => (
          <label className="member-option" key={u.id}>
            <input
              type="checkbox"
              checked={selected.includes(u.id)}
              onChange={(e) => toggle(u.id, e.target.checked)}
            />
            <Avatar name={u.name} portrait={u.portrait} size="small" />
            <span>
              {label(u)}
              <small>{u.email}</small>
            </span>
          </label>
        ))}
        {people.length > 0 && !matches.length && (
          <p className="muted member-empty" role="status">
            No one matches “{query.trim()}”.
          </p>
        )}
        {!people.length && (
          <p className="muted">
            No other people yet. An administrator can add accounts in workspace
            administration.
          </p>
        )}
        {people.length > 0 && people.every((u) => u.id === self) && (
          <p className="muted">
            You can message yourself now. An administrator can add more accounts
            in workspace administration.
          </p>
        )}
      </div>
    </fieldset>
  );
}
