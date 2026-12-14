import { useEffect, useEffectEvent, useState } from "react";
import { createPortal } from "react-dom";
import { Headphones, PhoneOff } from "lucide-react";
import type { Conversation, Message, User } from "../shared/types";
import { displayName, type People } from "./Navigation";
import { Avatar } from "./ui";
import { RING_EVERY_MS } from "./huddle-state";
import "./huddle-notice.css";

export interface IncomingCall {
  message: Message;
  // When it stops ringing unanswered.
  until: number;
}

// While a modal is open everything outside it is inert, so render inside the
// topmost modal. The card never takes focus from what someone is typing.
function useModalHost() {
  const [host, setHost] = useState<Element>(() => document.body);
  useEffect(() => {
    const update = () =>
      setHost(
        [...document.querySelectorAll("dialog")]
          .filter((dialog) => dialog.matches(":modal"))
          .at(-1) ?? document.body,
      );
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["open"],
    });
    return () => observer.disconnect();
  }, []);
  return host;
}

export default function IncomingHuddles({
  calls,
  conversations,
  people,
  user,
  silent,
  ring,
  onJoin,
  onDecline,
}: {
  calls: IncomingCall[];
  conversations: Conversation[];
  people: People;
  user: User;
  // Show the card without ringing, for example while already in a huddle.
  silent: boolean;
  ring: () => void;
  onJoin: (call: IncomingCall) => void;
  onDecline: (call: IncomingCall) => void;
}) {
  const host = useModalHost();
  const tick = useEffectEvent(() => {
    if (!silent) ring();
  });
  const ringing = calls.length > 0;
  useEffect(() => {
    if (!ringing) return;
    tick();
    const timer = setInterval(tick, RING_EVERY_MS);
    return () => clearInterval(timer);
  }, [ringing]);
  if (!ringing) return null;
  return createPortal(
    <section className="incoming-huddles" aria-label="Incoming huddles">
      {calls.map((call) => {
        const conversation = conversations.find(
          (c) => c.id === call.message.conversationId,
        );
        const caller =
          people.get(call.message.author.id) ?? call.message.author;
        const group = (conversation?.memberIds.length ?? 2) > 2;
        return (
          <div
            key={call.message.id}
            className="incoming-huddle"
            role="group"
            aria-label={`Huddle from ${caller.name}`}
          >
            <span className="incoming-huddle-caller">
              <Avatar name={caller.name} portrait={caller.portrait} size={48} />
            </span>
            <div className="incoming-huddle-text" role="alert">
              <strong>{caller.name}</strong>
              <span>
                <Headphones size={14} aria-hidden="true" />
                {group && conversation
                  ? `Huddle with ${displayName(conversation, people, user.id)}`
                  : "Invites you to a huddle"}
              </span>
            </div>
            <div className="incoming-huddle-actions">
              <button
                type="button"
                className="secondary small"
                onClick={() => onDecline(call)}
              >
                <PhoneOff size={16} aria-hidden="true" />
                Decline
              </button>
              <button
                type="button"
                className="primary small"
                onClick={() => onJoin(call)}
              >
                <Headphones size={16} aria-hidden="true" />
                Join
              </button>
            </div>
          </div>
        );
      })}
    </section>,
    host,
  );
}
