import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import {
  $getRoot,
  $getSelection,
  $isRangeSelection,
  createEditor,
} from "lexical";
import {
  clearSentDraft,
  createTypingIndicator,
  DRAFT_EVENT,
  readDraft,
  saveDraft,
} from "../../frontend/composer-draft";
import {
  $insertMention,
  $markdown,
  $mentionQuery,
  composerNodes,
  mentionMarkdown,
  mentionQuery,
  visualState,
} from "../../frontend/composer-markdown";

const member = { name: "Zoë Park", id: "2bff6125-be3d-4ed7-8cb7-fd6df9ffc742" };
const token = `@[Zoë Park](mention:${member.id})`;

describe("composer mentions", () => {
  test("the Markdown and visual representations use the same safe link", () => {
    expect(mentionMarkdown({ ...member, name: " [Zoë]\n\\Park* " })).toBe(
      token,
    );
    expect(mentionMarkdown({ ...member, name: "[]\n" })).toBe(
      `@[Member](mention:${member.id})`,
    );
    const source = `Hi **${token}**, [see this](https://example.com) ${token}`;
    const state = visualState(source)!;
    expect(state.read($markdown)).toBe(source);
    expect(state.read(() => $getRoot().getTextContent())).toBe(
      "Hi @Zoë Park, see this @Zoë Park",
    );
    expect(
      state.read(() =>
        $getRoot()
          .getAllTextNodes()
          .filter((node) => node.isToken()),
      ),
    ).toHaveLength(2);
  });

  test("an explicit choice replaces only the typed prefix and preserves the caret", () => {
    const editor = createEditor({
      nodes: composerNodes,
      onError(error) {
        throw error;
      },
    });
    editor.setEditorState(visualState("Hi @Zo!")!);
    editor.update(
      () => {
        const selection = $getRoot().getAllTextNodes()[0].select(6, 6);
        expect($mentionQuery()).toBe("Zo");
        $insertMention(selection, member, "Zo");
      },
      { discrete: true },
    );
    expect(editor.read($markdown)).toBe(`Hi ${token}!`);
    editor.update(
      () => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection)) throw new Error("Lost selection");
        selection.insertText(" and ");
        $insertMention(selection, member);
      },
      { discrete: true },
    );
    expect(editor.read($markdown)).toBe(`Hi ${token} and ${token}!`);
  });

  test("removing part of the visible mention cannot leave a hidden ping", () => {
    const editor = createEditor({ nodes: composerNodes });
    editor.setEditorState(visualState(`Hello ${token}!`)!);
    editor.update(
      () => {
        $getRoot().getAllTextNodes()[1].select(0, 1).removeText();
      },
      { discrete: true },
    );
    expect(editor.read($markdown)).toBe("Hello !");
  });

  test("plain text, mail addresses, code, and ordinary links stay non-mentions", () => {
    expect(mentionQuery("Hello @")).toBe("");
    expect(mentionQuery("(@Zoë")).toBe("Zoë");
    expect(mentionQuery("somebody@company")).toBeUndefined();
    expect(mentionQuery("@Zoë ")).toBeUndefined();
    const source = `@Zoë [Zoë](mention:${member.id}) \`${token}\``;
    const state = visualState(source)!;
    expect(state.read($markdown)).toBe(source);
    expect(
      state.read(() =>
        $getRoot()
          .getAllTextNodes()
          .some((node) => node.isToken()),
      ),
    ).toBe(false);
  });
});

describe("local drafts", () => {
  const stored = new Map<string, string>();
  beforeEach(() => {
    stored.clear();
    Object.assign(globalThis, {
      window: new EventTarget(),
      localStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => stored.set(key, value),
        removeItem: (key: string) => stored.delete(key),
      },
    });
  });
  afterEach(() => {
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "localStorage");
  });

  test("keys isolate accounts, conversations and threads; only text and mode are saved", () => {
    const events: unknown[] = [];
    window.addEventListener(DRAFT_EVENT, (event) =>
      events.push((event as CustomEvent).detail),
    );
    const draft = {
      markdown: token,
      mode: "rich" as const,
      attachments: ["private"],
    };
    saveDraft("me.room", draft);
    const record = JSON.parse(stored.get("omnichat.draft.me.room")!);
    expect(record).toEqual({ markdown: token, mode: "rich" });
    expect(readDraft("me.room")).toEqual(record);
    for (const other of ["you.room", "me.other", "thread.me.room", undefined])
      expect(readDraft(other)).toBeUndefined();
    saveDraft("me.room", { mode: "rich", markdown: "" });
    expect(stored.size).toBe(0);
    expect(events).toEqual([
      { draftKey: "me.room", hasDraft: true },
      { draftKey: "me.room", hasDraft: false },
    ]);
  });

  test("unsupported source stays exact and an old send cannot clear a newer draft", () => {
    const markdown = "| Item | Done |\n| --- | --- |\n| One | Yes |\n";
    saveDraft("me.room", { markdown, mode: "raw" });
    expect(visualState(markdown)).toBeUndefined();
    clearSentDraft("me.room", "old message");
    expect(readDraft("me.room")).toEqual({ markdown, mode: "raw" });
    clearSentDraft("me.room", markdown);
    expect(readDraft("me.room")).toBeUndefined();
  });

  test("malformed records are ignored and storage failure keeps the edit in this tab", () => {
    stored.set("omnichat.draft.me.room", "{");
    expect(readDraft("me.room")).toBeUndefined();
    localStorage.setItem = () => {
      throw new Error("quota exceeded");
    };
    const draft = { markdown: "keep this", mode: "rich" as const };
    expect(saveDraft("me.room", draft)).toBe(false);
    expect(readDraft("me.room")).toEqual(draft);
    clearSentDraft("me.room", draft.markdown);
    expect(readDraft("me.room")).toBeUndefined();
  });
});

test("typing starts only on edits, refreshes after three seconds and stops once on idle or send", () => {
  vi.useFakeTimers();
  try {
    const calls: boolean[] = [];
    const typing = createTypingIndicator((active) => calls.push(active));
    typing.stop();
    expect(calls).toEqual([]);
    typing.edit();
    vi.advanceTimersByTime(2999);
    typing.edit();
    expect(calls).toEqual([true]);
    vi.advanceTimersByTime(1);
    typing.edit();
    vi.advanceTimersByTime(3999);
    expect(calls).toEqual([true, true]);
    vi.advanceTimersByTime(1);
    expect(calls).toEqual([true, true, false]);
    typing.edit();
    typing.stop();
    typing.stop();
    vi.advanceTimersByTime(5000);
    expect(calls).toEqual([true, true, false, true, false]);
  } finally {
    vi.useRealTimers();
  }
});
