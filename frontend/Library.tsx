import { useEffect, useRef, useState } from "react";
import { useLocation, useSearchParams } from "react-router";
import { Bookmark, ChevronRight, Pin, Search } from "lucide-react";
import { plainMentions } from "../shared/mentions";
import type { Conversation, Message, User } from "../shared/types";
import { api, ApiError, errorMessage } from "./api";
import { displayName, type People } from "./Navigation";
import { Avatar, ErrorNotice, Modal } from "./ui";
import { fold } from "./search";
import "./library.css";

interface LibraryProps {
  mode: "search" | "saved" | "pins";
  // Search and saved messages cover one workspace: its conversations.
  workspaceId?: string;
  conversations: Conversation[];
  conversationId?: string;
  people: People;
  user: User;
  onJump: (message: Message) => void;
  onClose: () => void;
}

const views = {
  search: {
    title: "Search messages",
    subtitle: undefined,
    icon: Search,
    empty: "No matching messages. Try fewer words or another conversation.",
  },
  saved: {
    title: "Saved messages",
    subtitle: "Only visible to you",
    icon: Bookmark,
    empty: "No saved messages yet.",
  },
  pins: {
    title: "Pinned messages",
    subtitle: "Shared with this conversation",
    icon: Pin,
    empty: "No pinned messages yet.",
  },
};
const timestamp = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

// Keep previews inert, including links, images and GIFs. Show some context
// around a match even when it's far down a long message.
export function libraryExcerpt(
  message: Pick<Message, "markdown" | "attachments" | "giphyId">,
  query: string,
) {
  const text =
    plainMentions(message.markdown).trim().replace(/\s+/g, " ") ||
    (message.giphyId
      ? "GIF"
      : message.attachments.map((file) => file.name).join(", ") ||
        "Attachment");
  if (text.length <= 180) return text;
  const prefix = fold(query.match(/[\p{L}\p{N}]+/u)?.[0] ?? "");
  let start = 0;
  if (prefix) {
    for (const word of text.matchAll(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu)) {
      if (fold(word[0]).startsWith(prefix)) {
        start = Math.max(0, word.index - 32);
        break;
      }
    }
  }
  // Slicing UTF-16 text can split an emoji at either edge.
  const excerpt = text.slice(start, start + 180).replace(/\p{Surrogate}/gu, "");
  return `${start ? "…" : ""}${excerpt}${text.length > start + 180 ? "…" : ""}`;
}

export function libraryPath(
  mode: LibraryProps["mode"],
  term: string,
  scope: string,
  conversationId?: string,
  workspaceId?: string,
) {
  if (mode === "pins")
    return conversationId
      ? `/conversations/${encodeURIComponent(conversationId)}/pins`
      : "";
  const params = new URLSearchParams(workspaceId ? { workspaceId } : {});
  if (mode === "saved") return workspaceId ? `/saved?${params}` : "/saved";
  if (!/[\p{L}\p{N}]/u.test(term)) return "";
  params.set("q", term);
  if (scope) params.set("conversationId", scope);
  return `/search?${params}`;
}

export default function Library({
  mode,
  workspaceId,
  conversations,
  conversationId,
  people,
  user,
  onJump,
  onClose,
}: LibraryProps) {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const query = params.get("q") ?? "";
  const scope = params.get("in") ?? "";
  function update(key: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true, state: location.state });
  }
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => search.current?.focus(), [mode]);

  const locations = new Map<string, string>();
  for (const room of conversations) {
    if (!room.joined) continue;
    const name = displayName(room, people, user.id);
    locations.set(
      room.id,
      room.kind === "channel" ? `#${name}` : `DM with ${name}`,
    );
  }
  const term = mode === "search" ? query.trim() : "";
  const filter = locations.has(scope) ? scope : "";
  const path = libraryPath(mode, term, filter, conversationId, workspaceId);
  const { title, subtitle } = views[mode];

  return (
    <Modal wide title={title} subtitle={subtitle} onClose={onClose}>
      {mode === "search" && (
        <div className="library-controls">
          <div className="library-search">
            <Search size={18} aria-hidden />
            <input
              ref={search}
              type="search"
              placeholder="Search messages"
              aria-label="Search messages"
              autoComplete="off"
              maxLength={200}
              value={query}
              onChange={(event) => update("q", event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "ArrowDown" || event.nativeEvent.isComposing)
                  return;
                const first = event.currentTarget
                  .closest("dialog")
                  ?.querySelector<HTMLButtonElement>(".library-result");
                if (first) {
                  event.preventDefault();
                  first.focus();
                }
              }}
            />
          </div>
          <select
            aria-label="Search in"
            value={filter}
            onChange={(event) => update("in", event.target.value)}
          >
            <option value="">All conversations</option>
            {[...locations].map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </div>
      )}
      <Results
        key={`${user.id}:${path}`}
        path={path}
        query={term}
        locations={locations}
        mode={mode}
        onJump={onJump}
      />
    </Modal>
  );
}

interface Page {
  messages: Message[];
  hasMore: boolean;
}

// A new search or scope remounts this list, cancelling all outstanding pages
// and discarding the old results before the new request starts.
function Results({
  path,
  query,
  locations,
  mode,
  onJump,
}: Pick<LibraryProps, "mode" | "onJump"> & {
  path: string;
  query: string;
  locations: Map<string, string>;
}) {
  const [{ messages, hasMore }, setPage] = useState<Page>({
    messages: [],
    hasMore: false,
  });
  const [request, setRequest] = useState({ before: "" });
  const [loading, setLoading] = useState(Boolean(path));
  const [error, setError] = useState("");
  const more = useRef<HTMLButtonElement>(null);
  const next = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    const { before } = request;
    const cursor = before
      ? `${path.includes("?") ? "&" : "?"}before=${encodeURIComponent(before)}`
      : "";
    const timer = setTimeout(
      async () => {
        try {
          const data = await api<Page>(path + cursor, {
            signal: AbortSignal.any([
              controller.signal,
              AbortSignal.timeout(15_000),
            ]),
          });
          if (controller.signal.aborted) return;
          if (!Array.isArray(data.messages))
            throw new Error("Unable to load messages");
          setPage((current) => ({
            messages: before
              ? [...current.messages, ...data.messages]
              : data.messages,
            hasMore: data.hasMore,
          }));
        } catch (reason) {
          if (controller.signal.aborted) return;
          setError(
            reason instanceof ApiError && reason.status === 400 && before
              ? "This list changed. Reload to see the latest messages."
              : errorMessage(reason),
          );
        }
        setLoading(false);
      },
      mode === "search" && !before ? 250 : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [path, mode, request]);

  // Don't skip over the newly appended page when tabbing from Load more.
  useEffect(() => {
    if (
      document.activeElement === more.current ||
      document.activeElement === document.body
    )
      next.current?.focus();
  }, [messages]);

  function load(before = "") {
    setError("");
    setLoading(true);
    setRequest({ before });
  }
  const { icon: Icon, empty } = views[mode];
  const hint =
    !path && mode === "search"
      ? "Enter a word or part of a word to search your conversations."
      : empty;

  return (
    <div className="library-results" aria-busy={loading}>
      {!messages.length && !error && (
        <div className="library-state muted" role="status">
          <Icon size={24} aria-hidden />
          {loading ? "Loading messages…" : hint}
        </div>
      )}
      {!!messages.length && (
        <p className="sr-only" role="status">
          {messages.length} messages shown, newest first
        </p>
      )}
      {messages.map((message, index) => {
        const location =
          locations.get(message.conversationId) ?? "Conversation";
        return (
          <button
            type="button"
            className="library-result"
            key={message.id}
            ref={messages[index - 1]?.id === request.before ? next : undefined}
            onClick={() => onJump(message)}
          >
            <span className="sr-only">Jump to message by </span>
            <Avatar
              name={message.author.name}
              portrait={message.author.portrait}
              size={34}
            />
            <span className="library-copy">
              <span className="library-author">
                <strong>{message.author.name}</strong>
                <time dateTime={message.createdAt}>
                  {timestamp.format(new Date(message.createdAt))}
                </time>
              </span>
              <span className="library-location" title={location}>
                {location}
              </span>
              <span className="library-excerpt" dir="auto">
                {libraryExcerpt(message, query)}
              </span>
            </span>
            <ChevronRight size={17} aria-hidden />
          </button>
        );
      })}
      {error ? (
        <div className="library-actions">
          <ErrorNotice message={error} />
          <button className="secondary" onClick={() => load()}>
            {messages.length ? "Reload results" : "Try again"}
          </button>
        </div>
      ) : (
        hasMore && (
          <div className="library-actions">
            <button
              className="text-button"
              ref={more}
              aria-disabled={loading}
              onClick={() => {
                if (!loading) load(messages.at(-1)?.id);
              }}
            >
              {loading ? "Loading…" : "Load more"}
            </button>
          </div>
        )
      )}
    </div>
  );
}
