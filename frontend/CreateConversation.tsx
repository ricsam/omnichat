import { useState, type FormEvent } from "react";
import { LockKeyhole } from "lucide-react";
import type { Conversation, User } from "../shared/types";
import { api, json, errorMessage } from "./api";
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
          <fieldset className="member-picker">
            <legend>{kind === "dm" ? "To" : "Invite people"}</legend>
            {options.map((u) => (
              <label className="member-option" key={u.id}>
                <input
                  type="checkbox"
                  checked={members.includes(u.id)}
                  onChange={(e) =>
                    setMembers((list) =>
                      e.target.checked
                        ? [...list, u.id]
                        : list.filter((id) => id !== u.id),
                    )
                  }
                />
                <Avatar name={u.name} portrait={u.portrait} size="small" />
                <span>
                  {u.id === self ? `${u.name} (you)` : u.name}
                  <small>{u.email}</small>
                </span>
              </label>
            ))}
            {users.length <= 1 && (
              <p className="muted">
                {kind === "dm"
                  ? "You can message yourself now. An administrator can add more accounts in workspace administration."
                  : "No other people yet. An administrator can add accounts in workspace administration."}
              </p>
            )}
          </fieldset>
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
