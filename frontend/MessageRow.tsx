import { useState } from "react";
import { Pencil, Trash2 } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { User, Message } from "../shared/types";
import { api, json, errorMessage } from "./api";
import { Avatar } from "./ui";
import { FileCard } from "./Attachments";
const time = (date: string) =>
  new Date(date).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
export default function MessageRow({
  message,
  author,
  user,
  onError,
  onUpdated,
  onDeleted,
}: {
  message: Message;
  author?: User;
  user: User;
  onError: (s: string) => void;
  onUpdated: (m: Message) => void;
  onDeleted: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(message.markdown);
  const [busy, setBusy] = useState(false);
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
        {editing ? (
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
        {message.attachments.length > 0 && (
          <div className="message-files">
            {message.attachments.map((file) => (
              <FileCard key={file.id} file={file} />
            ))}
          </div>
        )}
      </div>
      {(message.author.id === user.id || user.role === "admin") && (
        <div className="message-actions">
          {message.author.id === user.id && (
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
          <button
            className="icon-button danger"
            aria-label="Delete message"
            disabled={busy}
            onClick={() => void remove()}
          >
            <Trash2 size={15} />
          </button>
        </div>
      )}
    </article>
  );
}
