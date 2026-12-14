import type { Message, RealtimeEvent } from "../shared/types";
export type MessageEvent = Exclude<
  RealtimeEvent,
  { type: "ready" | "conversations.changed" }
>;

/** Apply live updates without pulling edited history into the latest page. */
export function applyMessageEvent(
  messages: Message[],
  event: MessageEvent,
): Message[] {
  if (event.type === "message.deleted")
    return messages.filter((message) => message.id !== event.messageId);
  const exists = messages.some((message) => message.id === event.message.id);
  if (exists)
    return messages.map((message) =>
      message.id === event.message.id ? event.message : message,
    );
  return event.type === "message.created"
    ? [...messages, event.message]
    : messages;
}

/** Replay events received while an HTTP snapshot was in flight, including deletes. */
export function reconcileMessages(
  snapshot: Message[],
  events: MessageEvent[],
  conversationId: string,
): Message[] {
  return events
    .filter(
      (event) =>
        (event.type === "message.deleted"
          ? event.conversationId
          : event.message.conversationId) === conversationId,
    )
    .reduce(applyMessageEvent, snapshot);
}
