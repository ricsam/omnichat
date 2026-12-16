import type { Conversation, HuddleState, Message } from "../shared/types";

// How long an incoming huddle rings before it counts as unanswered.
export const RING_MS = 30_000;
// One ring every few seconds: the chime, then a pause.
export const RING_EVERY_MS = 4_000;

export const huddleLive = (message: Pick<Message, "huddleState">) =>
  message.huddleState?.endedAt === null;

/** How long an ended huddle lasted, or null when unknown or still live. */
export function huddleLength(state: HuddleState): string | null {
  if (!state.endedAt) return null;
  const ms = Date.parse(state.endedAt) - Date.parse(state.startedAt);
  if (!(ms > 0)) return null;
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "less than a minute";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

/** Clock-style time since a huddle started, such as 4:05 or 1:02:09. */
export function elapsed(startedAt: string, now: number) {
  const seconds = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000));
  const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60];
  const clock = parts[0]
    ? `${parts[0]}:${String(parts[1]).padStart(2, "0")}`
    : String(parts[1]);
  return `${clock}:${String(seconds % 60).padStart(2, "0")}`;
}

/** "Jamie Chen", "Jamie Chen and you", "Jamie, Sam and 2 others". */
export function nameList(
  ids: string[],
  name: (id: string) => string,
  self: string,
) {
  const names = ids.filter((id) => id !== self).map(name);
  if (ids.includes(self)) names.push("you");
  const text =
    names.length <= 2
      ? names.join(" and ")
      : names.length === 3
        ? `${names[0]}, ${names[1]} and ${names[2]}`
        : `${names[0]}, ${names[1]} and ${names.length - 2} others`;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Huddles in direct messages ring the other members until they join or
 * decline. Channel huddles and muted conversations only chime once.
 */
export function ringsFor(
  message: Message,
  conversation: Conversation | undefined,
  userId: string,
) {
  const state = message.huddleState;
  return Boolean(
    state &&
    state.endedAt === null &&
    conversation?.id === message.conversationId &&
    conversation.kind === "dm" &&
    conversation.joined &&
    !conversation.muted &&
    conversation.memberIds.some((id) => id !== userId) &&
    !state.participantIds.includes(userId) &&
    !state.declinedIds.includes(userId),
  );
}

/** What the caller sees while nobody else has joined a direct message huddle. */
export function callStatus(
  state: HuddleState | undefined,
  others: string[],
  name: (id: string) => string,
  now: number,
) {
  if (!state || state.endedAt || !others.length) return null;
  if (others.some((id) => state.activeIds.includes(id))) return null;
  const waiting = others.filter((id) => !state.declinedIds.includes(id));
  if (!waiting.length) return `${nameList(others, name, "")} declined`;
  const ringing = now - Date.parse(state.startedAt) < RING_MS;
  const declined = others.filter((id) => state.declinedIds.includes(id));
  const prefix = declined.length
    ? `${nameList(declined, name, "")} declined. `
    : "";
  return ringing
    ? `${prefix}Calling ${nameList(waiting, name, "")}…`
    : `${prefix}${nameList(waiting, name, "")} didn't answer`;
}
