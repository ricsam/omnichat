import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { Conversation, Message } from "../shared/types";
import { api, errorMessage, json } from "./api";
import {
  applyTimelineEvent,
  eventConversation,
  placeMessage,
  reconcileMessages,
  type MessageEvent,
} from "./message-state";

type Page = { messages: Message[]; hasMore: boolean; hasNewer: boolean };

// Search and unread jumps open a bounded window. Do not mix the tail of the
// conversation into a historical window, or acknowledge messages in the gap.
export function useTimeline(
  conversation: Conversation | undefined,
  covered: boolean,
  refresh: () => void,
  onError: (text: string) => void,
  messageId?: string,
) {
  const id = conversation?.joined ? conversation.id : undefined;
  const current = useRef(id);
  current.current = id;
  const [messages, setMessages] = useState<Message[]>([]);
  const [loading, setLoading] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [hasNewer, setHasNewer] = useState(false);
  const [paging, setPaging] = useState(false);
  const [highlight, setHighlight] = useState<string>();
  const [divider, setDivider] = useState<string>();
  const [atEnd, setAtEnd] = useState(true);
  const [visible, setVisible] = useState(!document.hidden);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pending = useRef<MessageEvent[] | null>(null);
  const scrollTarget = useRef<string | null>(null);
  const stick = useRef(true);
  const gap = useRef(false);
  const older = useRef(false);
  // Thread roots promoted by a deletion, until their update arrives.
  const promoted = useRef(new Set<string>());
  const subscribers = useRef(new Set<(event: MessageEvent) => void>());
  const subscribe = useCallback((fn: (event: MessageEvent) => void) => {
    subscribers.current.add(fn);
    return () => {
      subscribers.current.delete(fn);
    };
  }, []);
  const receive = useCallback((event: MessageEvent) => {
    if (eventConversation(event) !== current.current) return;
    for (const fn of subscribers.current) fn(event);
    pending.current?.push(event);
    if (event.type === "message.deleted" && event.newRootId)
      promoted.current.add(event.newRootId);
    if (gap.current && event.type === "message.created") return;
    // A promoted thread-only reply now anchors its thread in the timeline.
    const place =
      event.type === "message.updated" &&
      promoted.current.delete(event.message.id);
    setMessages((list) => {
      const next = applyTimelineEvent(list, event);
      return place
        ? placeMessage(next, event.message, {
            older: older.current,
            newer: gap.current,
          })
        : next;
    });
  }, []);
  const load = useCallback(
    async (
      room: string,
      options: { around?: string; before?: string; after?: string } = {},
    ) => {
      const append = options.after || options.before;
      const events: MessageEvent[] = [];
      pending.current = events;
      setPaging(!!append);
      setLoading(!append);
      try {
        const page = await api<Page>(
          `/conversations/${room}/messages?${new URLSearchParams(options)}`,
        );
        if (pending.current !== events || room !== current.current) return;
        const atTail = !options.before && !page.hasNewer;
        const rows = reconcileMessages(
          page.messages,
          events.filter((event) => atTail || event.type !== "message.created"),
          room,
        );
        const scroller = scrollRef.current;
        const oldHeight = scroller?.scrollHeight ?? 0;
        if (!options.after) {
          older.current = page.hasMore;
          setHasMore(page.hasMore);
        }
        if (!options.before) {
          gap.current = page.hasNewer;
          setHasNewer(page.hasNewer);
        }
        if (!append) {
          stick.current = !options.around;
          scrollTarget.current = options.around ?? null;
          setHighlight(options.around);
          setMessages(rows);
        } else {
          stick.current = false;
          setMessages((list) => {
            const fresh = rows.filter(
              (m) => !list.some((old) => old.id === m.id),
            );
            return options.before ? [...fresh, ...list] : [...list, ...fresh];
          });
          if (options.before && scroller)
            requestAnimationFrame(() => {
              if (current.current === room)
                scroller.scrollTop += scroller.scrollHeight - oldHeight;
            });
        }
      } catch (e) {
        if (pending.current !== events || current.current !== room) return;
        if (options.around) {
          onError(
            "That message is no longer available. Showing the latest messages.",
          );
          refresh();
          void load(room);
        } else onError(errorMessage(e));
      } finally {
        if (pending.current === events) {
          pending.current = null;
          setLoading(false);
          setPaging(false);
        }
      }
    },
    [onError, refresh],
  );
  const first = conversation?.firstUnreadId;
  useEffect(() => {
    pending.current = null;
    gap.current = false;
    older.current = false;
    promoted.current.clear();
    setHasNewer(false);
    setHasMore(false);
    setMessages([]);
    setHighlight(undefined);
    setDivider(first);
    if (!id) return;
    const target = messageId ?? first;
    void load(id, target ? { around: target } : {});
    // Only the first unread marker at entry should move the viewport.
  }, [id, load, messageId]);
  function jump(messageId: string) {
    if (!id) return;
    if (!messages.some((m) => m.id === messageId))
      void load(id, { around: messageId });
    else {
      setHighlight(messageId);
      scrollRef.current
        ?.querySelector(`[data-message-id="${messageId}"]`)
        ?.scrollIntoView({ block: "center" });
    }
  }
  function onScroll() {
    const el = scrollRef.current;
    if (el) {
      stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      setAtEnd(stick.current);
    }
  }
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (scrollTarget.current) {
      el.querySelector(
        `[data-message-id="${scrollTarget.current}"]`,
      )?.scrollIntoView({ block: "center" });
      scrollTarget.current = null;
    } else if (stick.current) el.scrollTop = el.scrollHeight;
    onScroll();
  }, [messages, loading, first]);
  useEffect(() => {
    function visibility() {
      setVisible(!document.hidden);
    }
    document.addEventListener("visibilitychange", visibility);
    return () => document.removeEventListener("visibilitychange", visibility);
  }, []);
  const last = messages.at(-1);
  useEffect(() => {
    if (
      !id ||
      !first ||
      !last ||
      last.conversationId !== id ||
      !atEnd ||
      !visible ||
      covered ||
      loading ||
      hasNewer ||
      paging
    )
      return;
    // Wait for the viewport to settle and batch short bursts of incoming posts.
    const timer = setTimeout(() => {
      if (
        !stick.current ||
        document.hidden ||
        pending.current ||
        current.current !== id
      )
        return;
      void api(`/conversations/${id}/read`, json("PUT", { messageId: last.id }))
        .then(refresh)
        .catch((e) => {
          refresh();
          if (current.current === id) onError(errorMessage(e));
        });
    }, 450);
    return () => clearTimeout(timer);
  }, [
    id,
    first,
    last?.id,
    atEnd,
    visible,
    covered,
    loading,
    hasNewer,
    paging,
    refresh,
    onError,
  ]);
  function sent(message: Message) {
    if (message.conversationId !== current.current) return;
    if (gap.current) {
      void load(message.conversationId);
      return;
    }
    stick.current = true;
    setMessages((list) =>
      list.some((m) => m.id === message.id) ? [...list] : [...list, message],
    );
  }
  return {
    messages: id ? messages.filter((m) => m.conversationId === id) : [],
    setMessages,
    loading,
    hasMore,
    hasNewer,
    paging,
    highlight,
    divider: first ?? divider,
    scrollRef,
    onScroll,
    receive,
    subscribe,
    load,
    jump,
    sent,
  };
}
