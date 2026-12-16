import { useId, useState, type FormEvent, type ReactNode } from "react";
import {
  Archive,
  ArchiveRestore,
  Globe,
  LockKeyhole,
  LogOut,
  Trash2,
} from "lucide-react";
import {
  DESCRIPTION_MAX,
  TOPIC_MAX,
  channelNameInput,
  channelNameProblem,
} from "../shared/channels";
import type {
  Conversation,
  PostingPermission,
  User,
  Workspace,
} from "../shared/types";
import { api, errorMessage, json } from "./api";
import type { People } from "./Navigation";
import { ErrorNotice, Modal, TypedConfirmation } from "./ui";
import { abilitiesFor, longDate, workspaceActor } from "./workspaces";

const postingLabels: Record<PostingPermission, string> = {
  everyone: "Everyone",
  managers: "Only channel managers, owners and admins",
};

/** Leaving a private channel needs a new invitation to come back. */
export function confirmLeave(c: Conversation) {
  if (!c.private) return true;
  return window.confirm(
    c.memberIds.length <= 1
      ? `You're the last member of #${c.name}. Once you leave, nobody can open it or read its history.`
      : `Leave #${c.name}? It's private: you'll need a new invitation to come back.`,
  );
}

// A channel's settings, each section shown to the people who may change it
// (channelAbilities), with its own Save or action button.
export default function ChannelSettings({
  conversation: c,
  workspace,
  user,
  people,
  onClose,
  onChanged,
  onGone,
}: {
  conversation: Conversation;
  workspace?: Workspace;
  user: User;
  people: People;
  onClose: () => void;
  onChanged: () => Promise<void>;
  // The channel was deleted, or left while private: there's nothing to show.
  // Called once the server confirms; it refreshes the directory itself.
  onGone: () => void;
}) {
  const actor = workspaceActor(user, workspace);
  const can = abilitiesFor(actor, c, workspace);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  async function run(
    path: string,
    init: RequestInit,
    message: string,
    gone = false,
  ) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api(path, init);
      if (gone) {
        onGone();
        return;
      }
      await onChanged();
      setNotice(message);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  const patch = (data: Partial<Conversation>, message: string) =>
    run(`/conversations/${c.id}`, json("PATCH", data), message);
  const editable =
    can.rename || can.editDetails || can.setPosting || can.setDefault;
  const creator = c.createdBy ? people.get(c.createdBy)?.name : undefined;
  return (
    <Modal title="Channel settings" subtitle={`#${c.name}`} onClose={onClose}>
      <div className="channel-settings">
        {deleting ? (
          <TypedConfirmation
            title={`Delete #${c.name}?`}
            description="This permanently deletes the channel with its messages and files, for everyone. You can archive it instead to keep its history."
            expected={c.name}
            label="Type the channel name to confirm"
            action="Delete channel"
            busy={busy}
            error={error}
            onCancel={() => {
              setDeleting(false);
              setError("");
            }}
            onConfirm={() =>
              void run(
                `/conversations/${c.id}`,
                json("DELETE"),
                "Channel deleted.",
                true,
              )
            }
          />
        ) : (
          <>
            <div className="channel-facts-line muted">
              {c.private ? <LockKeyhole size={14} /> : <Globe size={14} />}
              <span>
                {c.private ? "Private channel" : "Public channel"}
                {creator &&
                  ` · Created by ${creator} on ${longDate(c.createdAt)}`}
              </span>
            </div>
            <ErrorNotice message={error} />
            {notice && (
              <p className="success-notice" role="status">
                {notice}
              </p>
            )}
            {c.archived && (
              <p className="admin-info">
                <Archive size={18} />
                {c.archivedAt
                  ? `Archived on ${longDate(c.archivedAt)}. Its history is read-only.`
                  : "This channel is archived. Its history is read-only."}
              </p>
            )}
            {can.rename && (
              <NameSection
                key={`name-${c.name}`}
                current={c.name}
                busy={busy}
                onSave={(name) => void patch({ name }, "Channel renamed.")}
              />
            )}
            {can.editDetails && (
              <DetailsSection
                key={`details-${c.topic}-${c.description}`}
                conversation={c}
                busy={busy}
                onSave={(topic, description) =>
                  void patch({ topic, description }, "Channel details saved.")
                }
              />
            )}
            {can.setPosting && (
              <PostingSection
                key={`posting-${c.posting}`}
                current={c.posting}
                busy={busy}
                onSave={(posting) =>
                  void patch({ posting }, "Posting permissions saved.")
                }
              />
            )}
            {can.setDefault && (
              <DefaultSection
                key={`default-${c.defaultChannel}`}
                current={c.defaultChannel}
                workspace={workspace?.name ?? "the workspace"}
                busy={busy}
                onSave={(defaultChannel) =>
                  void patch(
                    { defaultChannel },
                    defaultChannel
                      ? "New members will join this channel."
                      : "Removed from the default channels.",
                  )
                }
              />
            )}
            {!editable && <Facts conversation={c} />}
            <div className="channel-actions">
              {can.makePrivate && (
                <ActionButton
                  icon={<LockKeyhole size={16} />}
                  busy={busy}
                  onClick={() => {
                    if (
                      window.confirm(
                        `Make #${c.name} private? Only its members will see it and its history from now on, and it stops being a default channel.`,
                      )
                    )
                      void patch({ private: true }, "The channel is private.");
                  }}
                >
                  Change to a private channel
                </ActionButton>
              )}
              {can.makePublic && (
                <ActionButton
                  icon={<Globe size={16} />}
                  busy={busy}
                  onClick={() => {
                    if (
                      window.confirm(
                        `Make #${c.name} public? Everyone in ${workspace?.name ?? "the workspace"} will be able to find it, join it and read its whole history.`,
                      )
                    )
                      void patch({ private: false }, "The channel is public.");
                  }}
                >
                  Change to a public channel
                </ActionButton>
              )}
              {can.archive && (
                <ActionButton
                  icon={<Archive size={16} />}
                  busy={busy}
                  onClick={() => {
                    if (
                      window.confirm(
                        `Archive #${c.name}? Nobody can post in it until it's unarchived. Its members keep its history.`,
                      )
                    )
                      void run(
                        `/conversations/${c.id}/archive`,
                        json("POST"),
                        "Channel archived.",
                      );
                  }}
                >
                  Archive channel
                </ActionButton>
              )}
              {can.unarchive && (
                <ActionButton
                  icon={<ArchiveRestore size={16} />}
                  busy={busy}
                  onClick={() =>
                    void run(
                      `/conversations/${c.id}/unarchive`,
                      json("POST"),
                      "Channel unarchived.",
                    )
                  }
                >
                  Unarchive channel
                </ActionButton>
              )}
              {can.leave && (
                <ActionButton
                  icon={<LogOut size={16} />}
                  busy={busy}
                  onClick={() => {
                    if (confirmLeave(c))
                      void run(
                        `/conversations/${c.id}/leave`,
                        json("POST"),
                        "You left the channel.",
                        c.private,
                      );
                  }}
                >
                  Leave channel
                </ActionButton>
              )}
              {can.delete && (
                <ActionButton
                  danger
                  icon={<Trash2 size={16} />}
                  busy={busy}
                  onClick={() => {
                    setError("");
                    setNotice("");
                    setDeleting(true);
                  }}
                >
                  Delete channel
                </ActionButton>
              )}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

function ActionButton({
  icon,
  busy,
  danger = false,
  onClick,
  children,
}: {
  icon: ReactNode;
  busy: boolean;
  danger?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={danger ? "text-button danger" : "text-button"}
      disabled={busy}
      onClick={onClick}
    >
      {icon}
      {children}
    </button>
  );
}

function Section({
  title,
  onSubmit,
  children,
}: {
  title: string;
  onSubmit: () => void;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <form
      className="channel-section"
      aria-labelledby={id}
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <h3 id={id}>{title}</h3>
      {children}
    </form>
  );
}

/** The channel name field, with Slack's rules applied as the person types. */
export function ChannelNameField({
  value,
  onChange,
  touched,
  autoFocus = false,
  label = "Channel name",
  hideLabel = false,
}: {
  value: string;
  onChange: (name: string) => void;
  // Explain a problem only once the person has typed something.
  touched: boolean;
  autoFocus?: boolean;
  label?: string;
  // Under a heading that already says what the field is.
  hideLabel?: boolean;
}) {
  const help = useId();
  const name = useId();
  const problem = touched ? channelNameProblem(value) : null;
  return (
    <label>
      <span id={name} className={hideLabel ? "sr-only" : undefined}>
        {label}
      </span>
      <input
        name="name"
        required
        autoFocus={autoFocus}
        autoComplete="off"
        spellCheck={false}
        placeholder="e.g. design-studio"
        aria-labelledby={name}
        aria-invalid={!!problem}
        aria-describedby={help}
        value={value}
        onChange={(event) => onChange(channelNameInput(event.target.value))}
      />
      <span
        id={help}
        className={problem ? "field-help field-problem" : "field-help"}
      >
        {problem ?? "Lowercase letters, numbers, hyphens and underscores."}
      </span>
    </label>
  );
}

function NameSection({
  current,
  busy,
  onSave,
}: {
  current: string;
  busy: boolean;
  onSave: (name: string) => void;
}) {
  const [name, setName] = useState(current);
  const changed = name !== current;
  const valid = !channelNameProblem(name);
  return (
    <Section
      title="Channel name"
      onSubmit={() => {
        if (changed && valid) onSave(name);
      }}
    >
      <ChannelNameField
        value={name}
        onChange={setName}
        touched={changed}
        hideLabel
      />
      <div className="form-actions">
        <button className="primary small" disabled={busy || !changed || !valid}>
          Save name
        </button>
      </div>
    </Section>
  );
}

function DetailsSection({
  conversation,
  busy,
  onSave,
}: {
  conversation: Conversation;
  busy: boolean;
  onSave: (topic: string, description: string) => void;
}) {
  const [topic, setTopic] = useState(conversation.topic);
  const [description, setDescription] = useState(conversation.description);
  const changed =
    topic !== conversation.topic || description !== conversation.description;
  return (
    <Section
      title="Topic and description"
      onSubmit={() => {
        if (changed) onSave(topic.trim(), description.trim());
      }}
    >
      <label>
        Topic <span className="muted">(shown in the channel's header)</span>
        <input
          name="topic"
          maxLength={TOPIC_MAX}
          placeholder="What's happening now?"
          value={topic}
          onChange={(event) => setTopic(event.target.value)}
        />
      </label>
      <label>
        Description
        <textarea
          name="description"
          rows={3}
          maxLength={DESCRIPTION_MAX}
          placeholder="What's this channel for?"
          value={description}
          onChange={(event) => setDescription(event.target.value)}
        />
      </label>
      <div className="form-actions">
        <button className="primary small" disabled={busy || !changed}>
          Save topic and description
        </button>
      </div>
    </Section>
  );
}

function PostingSection({
  current,
  busy,
  onSave,
}: {
  current: PostingPermission;
  busy: boolean;
  onSave: (posting: PostingPermission) => void;
}) {
  const [posting, setPosting] = useState(current);
  const help = useId();
  return (
    <Section
      title="Posting"
      onSubmit={() => {
        if (posting !== current) onSave(posting);
      }}
    >
      <div
        className="channel-options"
        role="radiogroup"
        aria-label="Who can post"
        aria-describedby={help}
      >
        {(["everyone", "managers"] as const).map((value) => (
          <label key={value} className="checkbox-label">
            <input
              type="radio"
              name="posting"
              checked={posting === value}
              onChange={() => setPosting(value)}
            />
            {postingLabels[value]}
          </label>
        ))}
      </div>
      <span id={help} className="field-help">
        Everyone can still reply in threads.
      </span>
      <div className="form-actions">
        <button
          className="primary small"
          disabled={busy || posting === current}
        >
          Save posting
        </button>
      </div>
    </Section>
  );
}

function DefaultSection({
  current,
  workspace,
  busy,
  onSave,
}: {
  current: boolean;
  workspace: string;
  busy: boolean;
  onSave: (defaultChannel: boolean) => void;
}) {
  const [value, setValue] = useState(current);
  return (
    <Section
      title="Default channel"
      onSubmit={() => {
        if (value !== current) onSave(value);
      }}
    >
      <label className="checkbox-label">
        <input
          type="checkbox"
          checked={value}
          onChange={(event) => setValue(event.target.checked)}
        />
        New members of {workspace} join automatically
      </label>
      <div className="form-actions">
        <button className="primary small" disabled={busy || value === current}>
          Save default channel
        </button>
      </div>
    </Section>
  );
}

// What people who can't change anything see.
function Facts({ conversation: c }: { conversation: Conversation }) {
  return (
    <dl className="channel-facts">
      <dt>Name</dt>
      <dd>#{c.name}</dd>
      {c.topic && (
        <>
          <dt>Topic</dt>
          <dd>{c.topic}</dd>
        </>
      )}
      {c.description && (
        <>
          <dt>Description</dt>
          <dd>{c.description}</dd>
        </>
      )}
      <dt>Posting</dt>
      <dd>{postingLabels[c.posting]}</dd>
      {c.defaultChannel && (
        <>
          <dt>Default channel</dt>
          <dd>New members join automatically</dd>
        </>
      )}
    </dl>
  );
}
