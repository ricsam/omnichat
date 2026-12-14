export interface Draft {
  markdown: string;
  mode: "rich" | "raw";
}

export const DRAFT_EVENT = "omnichat:draft";

// A blocked or full localStorage must not lose edits when switching rooms
// within this tab. A null value masks an older, successfully sent draft.
const unsaved = new Map<string, Draft | null>();

export function readDraft(draftKey?: string): Draft | undefined {
  if (!draftKey) return;
  if (unsaved.has(draftKey)) return unsaved.get(draftKey) ?? undefined;
  try {
    const value = localStorage.getItem(`omnichat.draft.${draftKey}`);
    if (!value) return;
    const draft = JSON.parse(value);
    if (
      typeof draft?.markdown === "string" &&
      draft.markdown &&
      (draft.mode === "rich" || draft.mode === "raw")
    )
      return { markdown: draft.markdown, mode: draft.mode };
  } catch {
    // Ignore unavailable storage and malformed records.
  }
}

export function saveDraft(draftKey: string | undefined, draft?: Draft) {
  if (!draftKey) return true;
  const key = `omnichat.draft.${draftKey}`;
  // Only persist the source and mode, never attachments or reply metadata.
  const next = draft?.markdown
    ? { markdown: draft.markdown, mode: draft.mode }
    : null;
  try {
    if (next) localStorage.setItem(key, JSON.stringify(next));
    else localStorage.removeItem(key);
    unsaved.delete(draftKey);
  } catch {
    unsaved.set(draftKey, next);
  }
  window.dispatchEvent(
    new CustomEvent(DRAFT_EVENT, { detail: { draftKey, hasDraft: !!next } }),
  );
  return !unsaved.has(draftKey);
}

// A send may finish after the user left this room and started a new draft.
export function clearSentDraft(draftKey: string | undefined, sent: string) {
  if (readDraft(draftKey)?.markdown === sent) saveDraft(draftKey);
}

export function createTypingIndicator(notify: (typing: boolean) => void) {
  let idle: ReturnType<typeof setTimeout> | undefined;
  let lastSent = 0;
  function stop() {
    if (idle === undefined) return;
    clearTimeout(idle);
    idle = undefined;
    notify(false);
  }
  function edit() {
    const now = Date.now();
    const announce = idle === undefined || now - lastSent >= 3000;
    clearTimeout(idle);
    idle = setTimeout(stop, 4000);
    if (announce) {
      lastSent = now;
      notify(true);
    }
  }
  return { edit, stop };
}
