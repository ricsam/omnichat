import { useEffect, useRef, useState, type FormEvent } from "react";
import { LockKeyhole, Search, X } from "lucide-react";
import { channelNameProblem, DESCRIPTION_MAX } from "../shared/channels";
import { isWorkspaceAdmin } from "../shared/permissions";
import type { Conversation, User, Workspace } from "../shared/types";
import { api, json, errorMessage } from "./api";
import { ChannelNameField } from "./ChannelSettings";
import { findPeople } from "./search";
import { Avatar, Modal, ErrorNotice } from "./ui";
import { workspaceActor, workspaceMembers, workspaceRole } from "./workspaces";
export default function CreateConversation({
  kind,
  users,
  user,
  workspace,
  onClose,
  onCreated,
}: {
  kind: "channel" | "dm";
  // The directory: everyone the signed-in person shares a workspace with.
  users: User[];
  user: User;
  // Where the conversation goes.
  workspace: Workspace;
  onClose: () => void;
  onCreated: (c: Conversation) => Promise<void>;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const [touched, setTouched] = useState(false);
  const [privateChannel, setPrivate] = useState(false);
  const [members, setMembers] = useState<string[]>([]);
  // People of this workspace; only owners and admins invite guests to
  // private channels.
  const guests =
    kind === "dm" || isWorkspaceAdmin(workspaceActor(user, workspace));
  const others = workspaceMembers(users, workspace.id).filter(
    (person) =>
      person.id !== user.id &&
      (guests || workspaceRole(person, workspace.id) !== "guest"),
  );
  // A DM can hold notes to yourself: you come first.
  const people =
    kind === "dm"
      ? [users.find((person) => person.id === user.id) ?? user, ...others]
      : others;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (kind === "channel" && channelNameProblem(name)) {
      setTouched(true);
      return;
    }
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    try {
      const result = await api<{ conversation: Conversation }>(
        kind === "dm" ? "/dms" : "/conversations",
        json(
          "POST",
          kind === "dm"
            ? { workspaceId: workspace.id, userIds: members }
            : {
                workspaceId: workspace.id,
                name,
                description: form.get("description"),
                private: privateChannel,
                memberIds: privateChannel ? members : [],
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
      subtitle={workspace.name}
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
            <ChannelNameField
              value={name}
              onChange={(next) => {
                setName(next);
                setTouched(true);
              }}
              touched={touched}
            />
            <label>
              Description <span className="muted">(optional)</span>
              <input
                name="description"
                maxLength={DESCRIPTION_MAX}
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
            people={people}
            self={user.id}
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
export function PeoplePicker({
  legend,
  people,
  self,
  selected,
  onChange,
  autoFocus,
  empty = "No other people yet. An owner or admin can add people in workspace administration.",
}: {
  legend: string;
  people: User[];
  // The signed-in person, labelled as you when listed.
  self?: string;
  selected: string[];
  onChange: (ids: string[]) => void;
  autoFocus: boolean;
  // What to say when there's nobody to pick.
  empty?: string;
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
        {!people.length && <p className="muted">{empty}</p>}
        {people.length > 0 && people.every((u) => u.id === self) && (
          <p className="muted">
            You can message yourself now. An owner or admin can add more people
            in workspace administration.
          </p>
        )}
      </div>
    </fieldset>
  );
}
