import { useEffect, useEffectEvent, useRef } from "react";
import type { Conversation, Message } from "../shared/types";
import { usePreference } from "./usePreference";

// A soft two-note tap for messages and a longer rising chime for huddles.
const chimes = {
  messages: [660, 880],
  huddles: [523, 659, 784, 1047],
};
type Sound = keyof typeof chimes;

export function useNotificationSounds(
  userId: string,
  conversations: Conversation[],
  dndUntil: string | null,
) {
  const messages = usePreference(userId, "messageSounds", true);
  const huddles = usePreference(userId, "huddleSounds", true);
  const context = useRef<AudioContext | null>(null);

  function unlock() {
    try {
      const audio = (context.current ??= new AudioContext());
      if (audio.state === "suspended") void audio.resume().catch(() => {});
      return audio;
    } catch {
      // Sounds are optional; some browsers block Web Audio entirely.
    }
  }
  useEffect(() => {
    // Unlock within a trusted gesture, not when a network event arrives.
    if (navigator.userActivation?.hasBeenActive) unlock();
    window.addEventListener("click", unlock, true);
    window.addEventListener("keydown", unlock, true);
    return () => {
      window.removeEventListener("click", unlock, true);
      window.removeEventListener("keydown", unlock, true);
      void context.current?.close();
      context.current = null;
    };
  }, []);

  function play(kind: Sound) {
    const audio = context.current;
    if (!audio || audio.state !== "running") return;
    const step = kind === "messages" ? 0.075 : 0.14;
    chimes[kind].forEach((frequency, index) => {
      const time = audio.currentTime + index * step;
      const tone = audio.createOscillator();
      const envelope = audio.createGain();
      tone.frequency.value = frequency;
      envelope.gain.setValueAtTime(0, time);
      envelope.gain.linearRampToValueAtTime(0.08, time + 0.012);
      envelope.gain.exponentialRampToValueAtTime(0.0001, time + 0.31);
      tone.connect(envelope).connect(audio.destination);
      tone.start(time);
      tone.stop(time + 0.32);
    });
  }
  // A thread-only reply names the members it alerts: thread participants
  // and mentions. Every other incoming message alerts the whole room.
  const notify = useEffectEvent((message: Message, alertIds?: string[]) => {
    if (
      message.author.id === userId ||
      (alertIds && !alertIds.includes(userId)) ||
      (dndUntil && Date.parse(dndUntil) > Date.now()) ||
      conversations.find((c) => c.id === message.conversationId)?.muted
    )
      return;
    const kind = message.huddle ? "huddles" : "messages";
    if ((message.huddle ? huddles : messages)[0]) play(kind);
  });
  return { notify, settings: { messages, huddles, play } };
}
