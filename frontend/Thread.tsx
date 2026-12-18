import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { MessagesSquare, X } from "lucide-react";
import type {
  Conversation,
  Message,
  PublicConfig,
  User,
} from "../shared/types";
import { api, ApiError, errorMessage, json } from "./api";
import Composer from "./Composer";
import {
  applyMessageEvent,
  eventConversation,
  type MessageEvent,
} from "./message-state";
import MessageRow from "./MessageRow";
import type { People } from "./Navigation";
import SidePanel from "./SidePanel";
import { ErrorNotice } from "./ui";
import "./thread.css";

interface ThreadProps {
  threadId: string;
  conversationId: string;
  // Where a reply can also be sent: a channel (by name) or a direct message.
  room: Pick<Conversation, "kind" | "name">;
  // A reply to scroll to and highlight once it is loaded.
  messageId?: string;
  onPromote: (id: string) => void;
  user: User;
  people: People;
  config: PublicConfig;
  enterToSend: boolean;
  onClose: () => void;
  subscribe: (fn: (event: MessageEvent) => void) => () => void;
  savedIds: ReadonlySet<string>;
  onSave: (message: Message) => Promise<void>;
  onPin: (message: Message) => Promise<void>;
  onTyping?: (typing: boolean) => void;
  // An archived channel's threads are read-only.
  readOnly?: boolean;
  // Workspace owners and admins delete other people's replies too.
  moderator?: boolean;
  // Where only channel managers post, others reply in the thread only.
  canAlsoSend?: boolean;
}

interface Page {
  root: Message;
  messages: Message[];
  hasMore: boolean;
}

// Keep live arrivals after the page break so they never advance the cursor
// past unread history. Once the server catches up it supplies the final order.
interface History {
  rows: Message[];
  hasMore: boolean;
  live: Message[];
}

function apply(history: History, event: MessageEvent): History {
  const { rows, live, hasMore } = history;
  if (event.type === "message.created") {
    if (
      rows.some((m) => m.id === event.message.id) ||
      live.some((m) => m.id === event.message.id)
    )
      return history;
    if (hasMore) return { ...history, live: applyMessageEvent(live, event) };
  }
  return {
    rows: applyMessageEvent(rows, event),
    live: hasMore ? applyMessageEvent(live, event) : [],
    hasMore,
  };
}

export default function Thread(props: ThreadProps) {
  const [deleted, setDeleted] = useState(false);
  const rootId = deleted ? null : props.threadId;
  return (
    <SidePanel
      label="Thread"
      name="thread"
      userId={props.user.id}
      className="thread-panel"
      sheetClassName="drawer thread-drawer"
      onClose={props.onClose}
    >
      {(docked) => (
        <>
          <header className="thread-heading">
            <MessagesSquare size={22} aria-hidden="true" />
            <h2>Thread</h2>
            <button
              className="icon-button"
              aria-label="Close thread"
              onClick={props.onClose}
            >
              <X size={21} />
            </button>
          </header>
          {rootId ? (
            <ThreadBody
              {...props}
              key={`${props.user.id}.${rootId}`}
              rootId={rootId}
              replaceRoot={(id) =>
                id ? props.onPromote(id) : setDeleted(true)
              }
              // Beside the conversation, opening a thread is for replying.
              // A phone's sheet shouldn't raise the keyboard over it.
              autoFocus={docked}
            />
          ) : (
            <p className="loading-messages" role="status">
              This thread was deleted.
            </p>
          )}
        </>
      )}
    </SidePanel>
  );
}

type ThreadBodyProps = Omit<
  ThreadProps,
  "threadId" | "onPromote" | "onClose"
> & {
  rootId: string;
  replaceRoot: (id: string | null) => void;
  // A huddle's chat is the thread of its notice, shown without the notice.
  // It stays in the huddle: there is no option to also send it to the room.
  variant?: "thread" | "huddle";
  // Put the caret in the reply box once the thread has loaded.
  autoFocus?: boolean;
};

export function ThreadBody({
  rootId,
  replaceRoot,
  conversationId,
  room,
  messageId,
  user,
  people,
  config,
  enterToSend,
  subscribe,
  savedIds,
  onSave,
  onPin,
  onTyping,
  readOnly = false,
  moderator = false,
  canAlsoSend = true,
  variant = "thread",
  autoFocus = false,
}: ThreadBodyProps) {
  const huddle = variant === "huddle";
  const [history, setHistory] = useState<History>();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  // Replies stay in the thread unless the sender also sends them to the room.
  const [alsoSend, setAlsoSend] = useState(false);
  const log = useRef<HTMLDivElement>(null);
  const highlighted = useRef<string | undefined>(undefined);
  // An HTTP send/edit can resolve after SSE has already removed it or its quote.
  const removed = useRef(new Set<string>());
  const pending = useRef<{
    controller: AbortController;
    events: MessageEvent[];
  } | null>(null);

  const receive = useCallback(
    (event: MessageEvent) => {
      const view = log.current;
      if (!view || eventConversation(event) !== conversationId) return;
      if ("message" in event) {
        const item = event.message;
        if (
          (item.id !== rootId && item.threadRootId !== rootId) ||
          removed.current.has(item.id)
        )
          return;
        if (item.replyTo && removed.current.has(item.replyTo.id))
          event = { ...event, message: { ...item, replyTo: null } };
      } else if (event.type === "message.deleted") {
        if (event.messageId === rootId) {
          replaceRoot(event.newRootId ?? null);
          return;
        }
        removed.current.add(event.messageId);
      }
      pending.current?.events.push(event);
      setHistory((previous) => previous && apply(previous, event));
      if (
        event.type === "message.created" &&
        (event.message.author.id === user.id ||
          view.scrollHeight - view.clientHeight - view.scrollTop < 80)
      ) {
        requestAnimationFrame(() => {
          view.scrollTop = view.scrollHeight;
        });
      }
    },
    [conversationId, rootId, replaceRoot, user.id],
  );

  const load = useCallback(
    async (previous?: History) => {
      if (pending.current) return;
      const controller = new AbortController();
      const events: MessageEvent[] = [];
      pending.current = { controller, events };
      setLoading(true);
      setLoadError("");
      try {
        const after = previous?.rows.at(-1)?.id;
        const page = await api<Page>(
          `/messages/${rootId}/thread?limit=50${after ? `&after=${after}` : ""}`,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        if (
          page.root.conversationId !== conversationId ||
          page.root.id !== rootId
        )
          throw new ApiError("Thread not found", 404);
        const rows = [
          page.root,
          ...(previous?.rows.slice(1) ?? []),
          ...page.messages,
        ];
        const loaded = new Set(rows.map((m) => m.id));
        const live =
          page.hasMore && previous
            ? previous.live.filter((m) => !loaded.has(m.id))
            : [];
        setHistory(events.reduce(apply, { rows, live, hasMore: page.hasMore }));
        // A chat opens at its latest messages.
        if (huddle && !previous)
          requestAnimationFrame(() => {
            if (log.current) log.current.scrollTop = log.current.scrollHeight;
          });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && [401, 403, 404].includes(error.status))
          setHistory(undefined);
        setLoadError(errorMessage(error));
      } finally {
        if (!controller.signal.aborted) {
          pending.current = null;
          setLoading(false);
        }
      }
    },
    [conversationId, rootId, huddle],
  );

  useEffect(() => subscribe(receive), [subscribe, receive]);
  useEffect(() => {
    void load();
    return () => {
      pending.current?.controller.abort();
      pending.current = null;
    };
  }, [load]);
  useLayoutEffect(() => {
    if (!messageId || highlighted.current === messageId) return;
    const target = log.current?.querySelector(
      `[data-message-id="${messageId}"]`,
    );
    if (!target) return;
    highlighted.current = messageId;
    target.scrollIntoView({ block: "center" });
  }, [history, messageId]);

  async function send(
    markdown: string,
    attachmentIds: string[],
    giphyId?: string,
  ) {
    const result = await api<{ message: Message }>(
      `/conversations/${conversationId}/messages`,
      json("POST", {
        markdown,
        attachmentIds,
        giphyId,
        replyToId: rootId,
        threadOnly: !(alsoSend && canAlsoSend),
      }),
    );
    receive({ type: "message.created", message: result.message });
    setAlsoSend(false);
  }

  const channel = room.kind === "channel";
  const sentNote = channel
    ? `Also sent to #${room.name}`
    : "Also sent as direct message";
  function row(item: Message) {
    return (
      <div
        key={item.id}
        data-message-id={item.id}
        className={item.id === messageId ? "message-target" : undefined}
      >
        <MessageRow
          message={
            item.replyTo?.id === rootId ? { ...item, replyTo: undefined } : item
          }
          note={item.threadRootId && !item.threadOnly ? sentNote : undefined}
          readOnly={readOnly}
          moderator={moderator}
          user={user}
          people={people}
          giphyEnabled={config.giphyEnabled}
          saved={savedIds.has(item.id)}
          onSave={() =>
            void onSave(item).catch((e) => setActionError(errorMessage(e)))
          }
          onPin={() =>
            void onPin(item).catch((e) => setActionError(errorMessage(e)))
          }
          onUpdated={(message) => receive({ type: "message.updated", message })}
          onDeleted={() =>
            receive({
              type: "message.deleted",
              conversationId,
              messageId: item.id,
              newRootId: item.id === rootId ? history?.rows[1]?.id : undefined,
            })
          }
          onReacted={(reactions) =>
            receive({
              type: "message.reactions",
              conversationId,
              messageId: item.id,
              reactions,
            })
          }
          onError={setActionError}
        />
      </div>
    );
  }

  const count = history?.hasMore
    ? history.rows[0].replyCount
    : (history?.rows.length ?? 1) - 1;
  // A huddle's thread is its chat.
  const nouns = history?.rows[0].huddle
    ? ["message", "messages"]
    : ["reply", "replies"];
  return (
    <>
      <div
        className="thread-log"
        ref={log}
        role="log"
        aria-label={huddle ? "Huddle chat messages" : "Thread messages"}
        aria-busy={loading}
        tabIndex={0}
      >
        {history && (
          <>
            {!huddle && row(history.rows[0])}
            {!huddle && (
              <div className="thread-divider">
                {count} {nouns[count === 1 ? 0 : 1]}
              </div>
            )}
            {count === 0 && (
              <p className="loading-messages">
                {huddle
                  ? "No messages yet. Everyone in this conversation can read the huddle chat, also after the huddle ends."
                  : "Be the first to reply."}
              </p>
            )}
            {history.rows.slice(1).map(row)}
          </>
        )}
        <ErrorNotice message={loadError} />
        {loading ? (
          <p role="status" className="loading-messages">
            {huddle ? "Loading messages…" : "Loading replies…"}
          </p>
        ) : (
          (loadError || history?.hasMore) && (
            <button
              className="older-messages"
              onClick={() => void load(loadError ? undefined : history)}
            >
              {loadError
                ? huddle
                  ? "Reload chat"
                  : "Reload thread"
                : huddle
                  ? "Load more messages"
                  : "Load more replies"}
            </button>
          )
        )}
        {history?.live.map(row)}
      </div>
      {history && readOnly && (
        <p className="thread-composer-note">
          This channel is archived. Its history is read-only.
        </p>
      )}
      {history && !readOnly && (
        <div className="composer-wrap thread-composer">
          {actionError && (
            <div className="thread-error">
              <ErrorNotice message={actionError} />
              <button
                className="icon-button"
                aria-label="Dismiss error"
                onClick={() => setActionError("")}
              >
                <X size={16} />
              </button>
            </div>
          )}
          <Composer
            conversationId={conversationId}
            draftKey={`thread.${user.id}.${rootId}`}
            enterToSend={enterToSend}
            giphyEnabled={config.giphyEnabled}
            maxUploadBytes={config.maxUploadBytes}
            members={[...people.values()]}
            // Typing shows in the conversation, so announce it only for a
            // reply that will appear there too.
            onTyping={alsoSend && canAlsoSend ? onTyping : undefined}
            onSend={send}
            autoFocus={autoFocus}
          />
          {!huddle && (
            <label className="checkbox-label thread-also-send">
              <input
                type="checkbox"
                checked={alsoSend && canAlsoSend}
                disabled={!canAlsoSend}
                aria-describedby={canAlsoSend ? undefined : `${rootId}-only`}
                onChange={(event) => {
                  setAlsoSend(event.target.checked);
                  if (!event.target.checked) onTyping?.(false);
                }}
              />
              {channel
                ? `Also send to #${room.name}`
                : "Also send as direct message"}
            </label>
          )}
          {!huddle && !canAlsoSend && (
            <span id={`${rootId}-only`} className="sr-only">
              Only channel managers, owners and admins can post in #{room.name}.
            </span>
          )}
        </div>
      )}
    </>
  );
}
