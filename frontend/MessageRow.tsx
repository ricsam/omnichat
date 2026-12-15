import { useState } from "react";
import { Link, useLocation } from "react-router";
import {
  Pencil,
  Reply,
  Trash2,
  MessagesSquare,
  Bookmark,
  Pin,
  Ellipsis,
} from "lucide-react";
import { mentionId } from "../shared/mentions";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { User, Message, Reaction } from "../shared/types";
import type { People } from "./Navigation";
import EmojiButton from "./EmojiButton";
import { GiphyImage } from "./Giphy";
import { api, json, errorMessage } from "./api";
import { Avatar } from "./ui";
import { FileCard } from "./Attachments";
import { messagePath } from "./routing";
import HuddleNotice from "./HuddleNotice";
const time = (date: string) =>
  new Date(date).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
export default function MessageRow({
  message,
  people,
  user,
  giphyEnabled,
  openHuddle,
  saved,
  note,
  onSave,
  onPin,
  onThread,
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
  saved: boolean;
  // A short remark above the content, such as where else a reply was sent.
  note?: string;
  onSave: () => void;
  onPin: () => void;
  onThread?: () => void;
  // Quote this message in the composer. Conversations reply in threads
  // instead, so only a thread offers it for its own replies.
  onReply?: () => void;
  onReacted: (reactions: Reaction[]) => void;
  onError: (s: string) => void;
  onUpdated: (m: Message) => void;
  onDeleted: () => void;
}) {
  const { pathname } = useLocation();
  const base = pathname.startsWith("/dm/") ? "dm" : "channels";
  const author = people.get(message.author.id);
  const [expanded, setExpanded] = useState(false);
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
    <article
      className={`message-row${message.mentionIds.includes(user.id) ? " mentioned" : ""}`}
      data-testid="message"
    >
      <Avatar
        name={author?.name || message.author.name}
        portrait={author ? author.portrait : message.author.portrait}
      />
      <div className="message-content">
        <div className="message-heading">
          <div className="message-meta">
            <strong>{author?.name || message.author.name}</strong>
            <Link
              className="message-permalink"
              to={messagePath(`/${base}/${message.conversationId}`, message)}
              title="Link to message"
            >
              <time
                dateTime={message.createdAt}
                title={new Date(message.createdAt).toLocaleString()}
              >
                {time(message.createdAt)}
              </time>
            </Link>
            {message.pinned && (
              <Pin aria-label="Pinned" className="message-mark" size={13} />
            )}
            {saved && (
              <Bookmark aria-label="Saved" className="message-mark" size={13} />
            )}
            {message.editedAt && <span className="edited">(edited)</span>}
          </div>
          {!editing && (
            <div
              className={`message-actions${expanded ? " expanded" : ""}`}
              onKeyDown={(e) => {
                if (e.key === "Escape") setExpanded(false);
              }}
              onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget))
                  setExpanded(false);
              }}
            >
              <EmojiButton
                reaction
                disabled={busy}
                onPick={(emoji) => void toggleReaction(emoji)}
              />
              {onReply && (
                <button
                  className="icon-button"
                  aria-label="Reply"
                  title="Reply"
                  onClick={onReply}
                >
                  <Reply size={17} />
                </button>
              )}
              {onThread && (
                <button
                  className="icon-button"
                  aria-label="Open thread"
                  title="Open thread"
                  onClick={onThread}
                >
                  <MessagesSquare size={16} />
                </button>
              )}
              <button
                className="icon-button more-actions"
                aria-expanded={expanded}
                aria-label="More message actions"
                onClick={() => setExpanded(!expanded)}
              >
                <Ellipsis size={17} />
              </button>
              <div className="extra-actions">
                <button
                  className="icon-button"
                  aria-label={saved ? "Unsave message" : "Save message"}
                  title={saved ? "Unsave message" : "Save for later"}
                  aria-pressed={saved}
                  onClick={onSave}
                >
                  <Bookmark size={16} />
                </button>
                <button
                  className="icon-button"
                  aria-label={message.pinned ? "Unpin message" : "Pin message"}
                  title={message.pinned ? "Unpin message" : "Pin for everyone"}
                  aria-pressed={message.pinned}
                  onClick={onPin}
                >
                  <Pin size={16} />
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
            </div>
          )}
        </div>
        {note && <p className="message-note">{note}</p>}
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
          <HuddleNotice
            message={message}
            people={people}
            user={user}
            onJoin={openHuddle}
            onChat={onThread}
          />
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
              urlTransform={(url) =>
                mentionId(url) ? url : defaultUrlTransform(url)
              }
              components={{
                a: ({ href, children }) => {
                  const id = mentionId(href ?? "");
                  if (id)
                    return message.mentionIds.includes(id) ? (
                      <span className="mention-label">
                        {people.get(id)?.name ?? "Former member"}
                      </span>
                    ) : (
                      <>{children}</>
                    );
                  return (
                    <a href={href} target="_blank" rel="noopener noreferrer">
                      {children}
                    </a>
                  );
                },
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
        {onThread && message.replyCount > 0 && !message.huddle && (
          <button className="thread-link" onClick={onThread}>
            <MessagesSquare size={15} />
            {message.replyCount}{" "}
            {message.replyCount === 1 ? "reply" : "replies"}
          </button>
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
