import { useCallback, useEffect, useRef, useState } from "react";
import type { Message, RealtimeEvent, User } from "../shared/types";
import { api, json, errorMessage } from "./api";

export function useActivity(self: string, onError: (message: string) => void) {
  const [online, setOnline] = useState<ReadonlySet<string>>(new Set());
  const [savedIds, setSavedIds] = useState<ReadonlySet<string>>(new Set());
  const [dndUntil, setDnd] = useState<string | null>(null);
  const [typing, setTyping] = useState(new Map<string, number>());
  const pendingPresence = useRef<Map<string, boolean> | null>(null);
  const savedGeneration = useRef(0);
  const prefsGeneration = useRef(0);
  const refreshSaved = useCallback(async () => {
    const generation = ++savedGeneration.current;
    const { ids } = await api<{ ids: string[] }>("/saved/ids");
    if (generation === savedGeneration.current) setSavedIds(new Set(ids));
  }, []);
  const preferences = useCallback(async (dndUntil?: string | null) => {
    const generation = ++prefsGeneration.current;
    const result = await api<{ dndUntil: string | null }>(
      "/me/notifications",
      dndUntil === undefined ? {} : json("PUT", { dndUntil }),
    );
    if (generation === prefsGeneration.current) setDnd(result.dndUntil);
  }, []);
  useEffect(() => {
    if (!dndUntil) return;
    const timer = setTimeout(
      () => void preferences().catch(() => setDnd(null)),
      Math.min(2147483647, Math.max(0, Date.parse(dndUntil) - Date.now())),
    );
    return () => clearTimeout(timer);
  }, [dndUntil, preferences]);
  useEffect(() => {
    if (!typing.size) return;
    const timer = setTimeout(
      () =>
        setTyping(
          (previous) =>
            new Map([...previous].filter(([, until]) => until > Date.now())),
        ),
      Math.max(0, Math.min(...typing.values()) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [typing]);
  const handleActivity = useCallback(
    (event: RealtimeEvent) => {
      const failure = (e: unknown) => onError(errorMessage(e));
      if (event.type === "ready") {
        const changes = new Map<string, boolean>();
        pendingPresence.current = changes;
        setTyping(new Map());
        void api<{ userIds: string[] }>("/presence")
          .then(({ userIds }) => {
            if (pendingPresence.current !== changes) return;
            const users = new Set(userIds);
            for (const [id, active] of changes) {
              if (active) users.add(id);
              else users.delete(id);
            }
            setOnline(users);
          })
          .catch(failure)
          .finally(() => {
            if (pendingPresence.current === changes)
              pendingPresence.current = null;
          });
        void preferences().catch(failure);
        void refreshSaved().catch(failure);
      } else if (event.type === "presence.changed") {
        pendingPresence.current?.set(event.userId, event.online);
        setOnline((prev) => {
          const next = new Set(prev);
          if (event.online) next.add(event.userId);
          else next.delete(event.userId);
          return next;
        });
      } else if (event.type === "typing" || event.type === "message.created") {
        const userId =
          event.type === "typing" ? event.userId : event.message.author.id;
        const conversationId =
          event.type === "typing"
            ? event.conversationId
            : event.message.conversationId;
        if (userId === self) return;
        const key = `${conversationId}:${userId}`;
        setTyping((prev) => {
          const next = new Map(prev);
          if (event.type === "typing" && event.typing)
            next.set(key, Date.now() + 6000);
          else next.delete(key);
          return next;
        });
      } else if (event.type === "saved.changed")
        void refreshSaved().catch(failure);
      else if (event.type === "inbox.changed")
        void preferences().catch(failure);
      else if (event.type === "message.deleted")
        setSavedIds((prev) => {
          if (!prev.has(event.messageId)) return prev;
          const next = new Set(prev);
          next.delete(event.messageId);
          return next;
        });
    },
    [onError, preferences, refreshSaved, self],
  );
  async function toggleSave(message: Message) {
    await api(
      `/messages/${message.id}/save`,
      json(savedIds.has(message.id) ? "DELETE" : "PUT"),
    );
    await refreshSaved();
  }
  function typingLabel(conversationId: string, members: User[]) {
    const names = members
      .filter((u) => typing.has(`${conversationId}:${u.id}`))
      .map((u) => u.name);
    if (!names.length) return "";
    if (names.length === 1) return `${names[0]} is typing…`;
    if (names.length === 2) return `${names.join(" and ")} are typing…`;
    return `${names[0]} and ${names.length - 1} others are typing…`;
  }
  return {
    online,
    savedIds,
    dndUntil,
    preferences,
    typingLabel,
    toggleSave,
    handleActivity,
  };
}
