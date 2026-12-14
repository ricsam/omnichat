import { useState } from "react";
import { Headphones, Pencil, Reply, Trash2 } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { User, Message, Reaction } from "../shared/types";
import type { People } from "./Navigation";
import EmojiButton from "./EmojiButton";
import { GiphyImage } from "./Giphy";
import { api, json, errorMessage } from "./api";
import { Avatar } from "./ui";
import { FileCard } from "./Attachments";
const time = (date: string) =>
  new Date(date).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
export default function MessageRow({
  message,
  people,
  user,
  giphyEnabled,
  openHuddle,
  onReply,
  onReacted,
  onError,
  onUpdated,
  onDeleted,
}: {
  message: Message;
  people: People;
  user: User;
  giphyEnabled: boolean;
  openHuddle?: () => void;
  onReply: () => void;
  onReacted: (reactions: Reaction[]) => void;
  onError: (s: string) => void;
  onUpdated: (m: Message) => void;
  onDeleted: () => void;
}) {
  const author = people.get(message.author.id);
  const own = message.author.id === user.id;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(message.markdown);
  const [busy, setBusy] = useState(false);
  async function toggleReaction(emoji: string) {
    const mine = message.reactions.some(
      (r) => r.emoji === emoji && r.userIds.includes(user.id),
    );
    setBusy(true);
    try {
      const { reactions } = await api<{ reactions: Reaction[] }>(
        `/messages/${message.id}/reactions`,
        json(mine ? "DELETE" : "PUT", { emoji }),
      );
      onReacted(reactions);
    } catch (e) {
      onError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  async function save() {
    setBusy(true);
    try {
      const result = await api<{ message: Message }>(
        `/messages/${message.id}`,
        json("PATCH", { markdown: draft }),
      );
      onUpdated(result.message);
      setEditing(false);
    } catch (e) {
      onError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    if (!confirm("Delete this message? This cannot be undone.")) return;
    setBusy(true);
    try {
      await api(`/messages/${message.id}`, json("DELETE"));
      onDeleted();
    } catch (e) {
      onError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <article className="message-row" data-testid="message">
      <Avatar
        name={author?.name || message.author.name}
        portrait={author ? author.portrait : message.author.portrait}
      />
      <div className="message-content">
        <div className="message-heading">
          <div className="message-meta">
            <strong>{author?.name || message.author.name}</strong>
            <time
              dateTime={message.createdAt}
              title={new Date(message.createdAt).toLocaleString()}
            >
              {time(message.createdAt)}
            </time>
            {message.editedAt && <span className="edited">(edited)</span>}
          </div>
          {!editing && (
            <div className="message-actions">
              <EmojiButton
                reaction
                disabled={busy}
                onPick={(emoji) => void toggleReaction(emoji)}
              />
              <button
                className="icon-button"
                aria-label="Reply"
                title="Reply"
                onClick={onReply}
              >
                <Reply size={17} />
              </button>
              {own && !message.huddle && (
                <button
                  className="icon-button"
                  aria-label="Edit message"
                  onClick={() => {
                    setDraft(message.markdown);
                    setEditing(true);
                  }}
                >
                  <Pencil size={15} />
                </button>
              )}
              {(own || user.role === "admin") && (
                <button
                  className="icon-button danger"
                  aria-label="Delete message"
                  disabled={busy}
                  onClick={() => void remove()}
                >
                  <Trash2 size={15} />
                </button>
              )}
            </div>
          )}
        </div>
        {message.replyTo !== undefined && (
          <div className="reply-preview">
            <Reply size={14} />
            {message.replyTo ? (
              <span>
                <strong>{message.replyTo.authorName}</strong>{" "}
                {message.replyTo.excerpt}
              </span>
            ) : (
              <span>Original message deleted</span>
            )}
          </div>
        )}
        {message.huddle ? (
          <div className="huddle-notice">
            <Headphones size={18} />
            {message.markdown}
            {openHuddle && (
              <button className="secondary small" onClick={openHuddle}>
                Open huddle
              </button>
            )}
          </div>
        ) : editing ? (
          <div className="message-edit">
            <textarea
              aria-label="Edit message Markdown"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            />
            <div className="button-row">
              <button
                className="secondary small"
                onClick={() => setEditing(false)}
              >
                Cancel
              </button>
              <button
                className="primary small"
                disabled={busy}
                onClick={() => void save()}
              >
                Save changes
              </button>
            </div>
          </div>
        ) : (
          <div className="markdown">
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              components={{
                a: (props) => (
                  <a {...props} target="_blank" rel="noopener noreferrer" />
                ),
                img: ({ alt }) => (
                  <span className="muted">
                    [External image: {alt || "image"}]
                  </span>
                ),
              }}
            >
              {message.markdown}
            </ReactMarkdown>
          </div>
        )}
        {message.giphyId &&
          (giphyEnabled ? (
            <GiphyImage id={message.giphyId} />
          ) : (
            <span className="muted">GIF · GIPHY disabled</span>
          ))}
        {message.attachments.length > 0 && (
          <div className="message-files">
            {message.attachments.map((file) => (
              <FileCard key={file.id} file={file} />
            ))}
          </div>
        )}
        {message.reactions.length > 0 && (
          <div
            className="message-reactions"
            role="group"
            aria-label="Reactions"
          >
            {message.reactions.map(({ emoji, userIds }) => {
              const mine = userIds.includes(user.id);
              const names = userIds
                .map((id) =>
                  id === user.id
                    ? "You"
                    : (people.get(id)?.name ?? "Former member"),
                )
                .join(", ");
              return (
                <button
                  key={emoji}
                  aria-pressed={mine}
                  disabled={busy}
                  title={names}
                  aria-label={`${emoji} ${userIds.length}: ${names}`}
                  onClick={() => void toggleReaction(emoji)}
                >
                  <span>{emoji}</span>
                  {userIds.length}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </article>
  );
}
