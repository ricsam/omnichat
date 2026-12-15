import { parseView } from "./routing";

// Moving a huddle to a new browser window. The new window runs its own copy
// of the app and joins the same LiveKit room with the same identity, so
// LiveKit replaces the old window's connection (DUPLICATE_IDENTITY). The call's
// device choices travel once, by postMessage, from the window that opened it:
// a link alone never joins a huddle or turns on a device.

export const HANDOFF_MESSAGE = "omnichat:huddle-handoff";
// How long the opener keeps the choices for the window it opened.
export const HANDOFF_TTL_MS = 60_000;
// How long a new window waits for its opener's answer.
export const CLAIM_TIMEOUT_MS = 2_000;

export interface HuddleHandoff {
  conversationId: string;
  microphone: boolean;
  camera: boolean;
  // Sharing can't move: it needs a new pick in the new window.
  screenShare: boolean;
  chat: boolean;
}
// What postMessage delivers: its sender, and data that anyone could send.
export interface Delivery {
  origin: string;
  source: unknown;
  data: unknown;
}

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
const flags = ["microphone", "camera", "screenShare", "chat"] as const;

/** The huddle window a URL opens: `/channels/:id/huddle?window=<uuid>`. */
export function huddleWindowTarget(pathname: string, search: string) {
  const route = parseView(pathname);
  const windowId = new URLSearchParams(search).get("window");
  if (
    route?.view !== "huddle" ||
    !route.id ||
    !windowId ||
    !uuid.test(windowId)
  )
    return null;
  return { conversationId: route.id, windowId };
}

/**
 * The opener's side: each handoff is offered to the one window opened for
 * it, once, until it expires.
 */
export class HandoffOffers {
  private offers = new Map<
    string,
    { handoff: HuddleHandoff; target: unknown; expires: number }
  >();
  constructor(
    private now: () => number = Date.now,
    private ttl = HANDOFF_TTL_MS,
  ) {}

  offer(id: string, handoff: HuddleHandoff, target: unknown) {
    this.offers.set(id, {
      handoff: { ...handoff },
      target,
      expires: this.now() + this.ttl,
    });
  }

  withdraw(id: string) {
    this.offers.delete(id);
  }

  /** The answer to a claim, or null: only the window opened for it, once. */
  answer({ origin, source, data }: Delivery, expectedOrigin: string) {
    const now = this.now();
    for (const [id, offer] of this.offers)
      if (offer.expires <= now) this.offers.delete(id);
    if (
      origin !== expectedOrigin ||
      !isRecord(data) ||
      data.type !== HANDOFF_MESSAGE ||
      "handoff" in data ||
      typeof data.id !== "string"
    )
      return null;
    const offer = this.offers.get(data.id);
    if (
      !offer ||
      !source ||
      offer.target !== source ||
      offer.handoff.conversationId !== data.conversationId
    )
      return null;
    this.offers.delete(data.id);
    return { type: HANDOFF_MESSAGE, id: data.id, handoff: offer.handoff };
  }
}

/**
 * The new window's side: accept an answer only from the window that opened
 * it, on the same origin, for this window's ID and conversation.
 */
export function acceptHandoff(
  { origin, source, data }: Delivery,
  expected: {
    origin: string;
    opener: unknown;
    id: string;
    conversationId: string;
  },
): HuddleHandoff | null {
  if (origin !== expected.origin || !source || source !== expected.opener)
    return null;
  if (
    !isRecord(data) ||
    data.type !== HANDOFF_MESSAGE ||
    data.id !== expected.id
  )
    return null;
  const handoff = data.handoff;
  if (
    !isRecord(handoff) ||
    handoff.conversationId !== expected.conversationId ||
    !flags.every((flag) => typeof handoff[flag] === "boolean")
  )
    return null;
  return {
    conversationId: expected.conversationId,
    microphone: handoff.microphone === true,
    camera: handoff.camera === true,
    screenShare: handoff.screenShare === true,
    chat: handoff.chat === true,
  };
}

const offers = new HandoffOffers();
let answering = false;

/**
 * Open the huddle in a new window and offer that window the call's state.
 * Call it from the click itself, so the browser allows the window. Returns
 * null when the browser blocked it.
 */
export function openHuddleWindow(huddleUrl: string, handoff: HuddleHandoff) {
  const id = crypto.randomUUID();
  const width = Math.min(1180, screen.availWidth);
  const height = Math.min(800, screen.availHeight);
  const opened = window.open(
    `${huddleUrl}?window=${id}`,
    `omnichat-huddle-${handoff.conversationId}`,
    `popup,width=${width},height=${height}`,
  );
  if (!opened) return null;
  if (!answering) {
    answering = true;
    window.addEventListener("message", (event) => {
      const answer = offers.answer(event, location.origin);
      if (answer) (event.source as Window).postMessage(answer, location.origin);
    });
  }
  offers.offer(id, handoff, opened);
  return { id, window: opened };
}

export const withdrawHuddleHandoff = (id: string) => offers.withdraw(id);

// One claim per window ID: React runs effects twice in development, and the
// opener answers only once.
const claims = new Map<string, Promise<HuddleHandoff | null>>();

/** In a huddle window: ask the window that opened it for the call's state. */
export function claimHuddleHandoff(windowId: string, conversationId: string) {
  let claim = claims.get(windowId);
  if (!claim) {
    claim = requestHandoff(windowId, conversationId);
    claims.set(windowId, claim);
  }
  return claim;
}

/** The handoff was used: joining again starts with devices off. */
export function forgetHuddleHandoff(windowId: string) {
  claims.set(windowId, Promise.resolve(null));
}

function requestHandoff(id: string, conversationId: string) {
  const opener: unknown = window.opener;
  if (!opener || opener === window) return Promise.resolve(null);
  return new Promise<HuddleHandoff | null>((resolve) => {
    const finish = (handoff: HuddleHandoff | null) => {
      clearTimeout(timer);
      window.removeEventListener("message", receive);
      resolve(handoff);
    };
    const receive = (event: MessageEvent) => {
      const handoff = acceptHandoff(event, {
        origin: location.origin,
        opener,
        id,
        conversationId,
      });
      if (handoff) finish(handoff);
    };
    const timer = setTimeout(() => finish(null), CLAIM_TIMEOUT_MS);
    window.addEventListener("message", receive);
    try {
      (opener as Window).postMessage(
        { type: HANDOFF_MESSAGE, id, conversationId },
        location.origin,
      );
    } catch {
      finish(null);
    }
  });
}
