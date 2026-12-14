import { replyPreview } from "../shared/replies";
import type { Message, RealtimeEvent } from "../shared/types";
export type MessageEvent = Extract<
  RealtimeEvent,
  { type: `message.${string}` }
>;

export const eventConversation = (event: MessageEvent) =>
  "message" in event ? event.message.conversationId : event.conversationId;

/** Apply live updates without pulling edited history into the latest page. */
export function applyMessageEvent(
  messages: Message[],
  event: MessageEvent,
): Message[] {
  if (event.type === "message.reactions")
    return messages.map((message) =>
      message.id === event.messageId
        ? { ...message, reactions: event.reactions }
        : message,
    );
  if (event.type === "message.deleted")
    return messages
      .filter((message) => message.id !== event.messageId)
      .map((message) => {
        const item =
          message.replyTo?.id === event.messageId
            ? { ...message, replyTo: null }
            : message;
        if (event.newRootId && item.threadRootId === event.messageId)
          return {
            ...item,
            threadRootId:
              item.id === event.newRootId ? undefined : event.newRootId,
          };
        return item;
      });
  const updated = event.message;
  if (
    event.type === "message.created" &&
    !messages.some((message) => message.id === updated.id)
  )
    return [...messages, updated];
  return messages.map((message) => {
    if (message.id === updated.id) return updated;
    if (message.replyTo?.id === updated.id)
      return { ...message, replyTo: replyPreview(updated) };
    return message;
  });
}

/** Replay events received while an HTTP snapshot was in flight, including deletes. */
export function reconcileMessages(
  snapshot: Message[],
  events: MessageEvent[],
  conversationId: string,
): Message[] {
  return events
    .filter((event) => eventConversation(event) === conversationId)
    .reduce(applyTimelineEvent, snapshot);
}

/** The conversation timeline leaves out replies kept in their thread. */
export function applyTimelineEvent(
  messages: Message[],
  event: MessageEvent,
): Message[] {
  if (event.type === "message.created" && event.message.threadOnly)
    return messages;
  return applyMessageEvent(messages, event);
}

/**
 * Show a message that joined the timeline after it was posted, such as a
 * thread-only reply promoted to thread root, where it belongs chronologically.
 * Skip it when it falls outside the loaded window: `older` and `newer` say
 * whether history is missing before or after the loaded messages.
 */
export function placeMessage(
  messages: Message[],
  message: Message,
  { older, newer }: { older: boolean; newer: boolean },
): Message[] {
  if (message.threadOnly || messages.some((m) => m.id === message.id))
    return messages;
  const index = messages.findIndex((m) => m.createdAt > message.createdAt);
  if ((index === 0 && older) || (index === -1 && newer)) return messages;
  if (index === -1) return [...messages, message];
  return [...messages.slice(0, index), message, ...messages.slice(index)];
}
