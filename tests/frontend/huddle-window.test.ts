import { describe, expect, test } from "bun:test";
import {
  HANDOFF_MESSAGE,
  HANDOFF_TTL_MS,
  HandoffOffers,
  acceptHandoff,
  huddleWindowTarget,
  type HuddleHandoff,
} from "../../frontend/huddle-window";
import { conversationUrl } from "../../frontend/routing";

const origin = "https://chat.example.test";
const conversationId = crypto.randomUUID();
const handoff: HuddleHandoff = {
  conversationId,
  microphone: true,
  camera: false,
  screenShare: true,
  chat: true,
};
// postMessage's source is a WindowProxy; any object stands in for one.
const opened = { name: "the window that was opened" };
const other = { name: "some other window" };

function offers(now = { time: 0 }) {
  const registry = new HandoffOffers(() => now.time);
  const id = crypto.randomUUID();
  registry.offer(id, handoff, opened);
  const claim = (
    overrides: Partial<{
      origin: string;
      source: unknown;
      data: unknown;
    }> = {},
  ) =>
    registry.answer(
      {
        origin,
        source: opened,
        data: { type: HANDOFF_MESSAGE, id, conversationId },
        ...overrides,
      },
      origin,
    );
  return { registry, id, claim, now };
}

describe("the opener's huddle handoff", () => {
  test("answers the window it opened once, with the call's state", () => {
    const { id, claim } = offers();
    expect(claim()).toEqual({ type: HANDOFF_MESSAGE, id, handoff });
    expect(claim()).toBeNull();
  });

  test("expires after a minute", () => {
    const fresh = offers();
    fresh.now.time = HANDOFF_TTL_MS - 1;
    expect(fresh.claim()).not.toBeNull();
    const stale = offers();
    stale.now.time = HANDOFF_TTL_MS;
    expect(stale.claim()).toBeNull();
  });

  test("ignores other origins, windows, IDs and conversations without using up the offer", () => {
    const { id, claim, registry } = offers();
    expect(claim({ origin: "https://evil.example.test" })).toBeNull();
    expect(claim({ origin: "null" })).toBeNull();
    expect(claim({ source: other })).toBeNull();
    expect(claim({ source: null })).toBeNull();
    for (const data of [
      { type: HANDOFF_MESSAGE, id: crypto.randomUUID(), conversationId },
      { type: HANDOFF_MESSAGE, id, conversationId: crypto.randomUUID() },
      { type: HANDOFF_MESSAGE, id },
      { type: "something-else", id, conversationId },
      // An answer echoed back is not a claim.
      { type: HANDOFF_MESSAGE, id, conversationId, handoff },
      `${HANDOFF_MESSAGE}:${id}`,
      null,
    ])
      expect(claim({ data })).toBeNull();
    expect(claim()?.handoff).toEqual(handoff);
    registry.offer(id, handoff, opened);
    registry.withdraw(id);
    expect(claim()).toBeNull();
  });

  test("keeps its own copy of the state it offered", () => {
    const registry = new HandoffOffers();
    const id = crypto.randomUUID();
    const state = { ...handoff };
    registry.offer(id, state, opened);
    state.microphone = false;
    expect(
      registry.answer(
        {
          origin,
          source: opened,
          data: { type: HANDOFF_MESSAGE, id, conversationId },
        },
        origin,
      )?.handoff.microphone,
    ).toBe(true);
  });
});

describe("the new window's huddle handoff", () => {
  const id = crypto.randomUUID();
  const expected = { origin, opener: opened, id, conversationId };
  const answer = { type: HANDOFF_MESSAGE, id, handoff };
  const accept = (overrides: Partial<Parameters<typeof acceptHandoff>[0]>) =>
    acceptHandoff(
      { origin, source: opened, data: answer, ...overrides },
      expected,
    );

  test("accepts its opener's answer for its own ID and conversation", () => {
    expect(accept({})).toEqual(handoff);
  });

  test("rejects other senders and malformed answers", () => {
    expect(accept({ origin: "https://evil.example.test" })).toBeNull();
    expect(accept({ source: other })).toBeNull();
    expect(accept({ source: null })).toBeNull();
    expect(
      acceptHandoff(
        { origin, source: null, data: answer },
        { ...expected, opener: null },
      ),
    ).toBeNull();
    for (const data of [
      { ...answer, id: crypto.randomUUID() },
      { ...answer, type: "other" },
      {
        ...answer,
        handoff: { ...handoff, conversationId: crypto.randomUUID() },
      },
      { ...answer, handoff: { ...handoff, microphone: "true" } },
      { ...answer, handoff: { conversationId } },
      { ...answer, handoff: null },
      // A claim is not an answer.
      { type: HANDOFF_MESSAGE, id, conversationId },
      null,
      "omnichat",
    ])
      expect(accept({ data })).toBeNull();
  });
});

test("only a huddle route with a window ID opens a huddle window", () => {
  const windowId = crypto.randomUUID();
  for (const kind of ["channel", "dm"] as const) {
    const base = conversationUrl({ kind, id: conversationId });
    expect(huddleWindowTarget(`${base}/huddle`, `?window=${windowId}`)).toEqual(
      {
        conversationId,
        windowId,
      },
    );
    expect(huddleWindowTarget(`${base}/huddle`, "")).toBeNull();
    expect(huddleWindowTarget(`${base}/huddle`, "?window=1")).toBeNull();
    expect(huddleWindowTarget(base, `?window=${windowId}`)).toBeNull();
    expect(
      huddleWindowTarget(`${base}/pins`, `?window=${windowId}`),
    ).toBeNull();
  }
  expect(huddleWindowTarget("/settings", `?window=${windowId}`)).toBeNull();
});
