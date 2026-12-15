import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { RichTextPlugin } from "@lexical/react/LexicalRichTextPlugin";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { ListPlugin } from "@lexical/react/LexicalListPlugin";
import { LinkPlugin } from "@lexical/react/LexicalLinkPlugin";
import { OnChangePlugin } from "@lexical/react/LexicalOnChangePlugin";
import { MarkdownShortcutPlugin } from "@lexical/react/LexicalMarkdownShortcutPlugin";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { $createQuoteNode, DRAG_DROP_PASTE } from "@lexical/rich-text";
import {
  INSERT_UNORDERED_LIST_COMMAND,
  INSERT_ORDERED_LIST_COMMAND,
} from "@lexical/list";
import { TOGGLE_LINK_COMMAND } from "@lexical/link";
import { mergeRegister } from "@lexical/utils";
import {
  $createParagraphNode,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $setSelection,
  type RangeSelection,
  COMMAND_PRIORITY_EDITOR,
  COMMAND_PRIORITY_HIGH,
  FORMAT_TEXT_COMMAND,
  CLEAR_HISTORY_COMMAND,
  PASTE_COMMAND,
} from "lexical";
import { $setBlocksType } from "@lexical/selection";
import {
  Bold,
  Italic,
  Code,
  List,
  ListOrdered,
  Link2,
  Quote,
  Paperclip,
  Reply,
  X,
  SendHorizontal,
  SquareM,
  Type,
  LoaderCircle,
} from "lucide-react";
import type { Attachment, ReplyPreview, User } from "../shared/types";
import {
  clearSentDraft,
  createTypingIndicator,
  readDraft,
  saveDraft,
  type Draft,
} from "./composer-draft";
import {
  $insertMention,
  $markdown,
  $mentionQuery,
  composerNodes,
  composerTransformers,
  mentionMarkdown,
  mentionQuery,
  visualState,
} from "./composer-markdown";
import { useMemberPicker } from "./composer-mentions";
import { droppedFiles, namePasted, pastedFiles } from "./composer-files";
import EmojiButton from "./EmojiButton";
import { GiphyPicker, GiphyImage } from "./Giphy";
import { createPortal } from "react-dom";

interface ComposerProps {
  onSend: (
    markdown: string,
    attachmentIds: string[],
    giphyId?: string,
  ) => Promise<void>;
  giphyEnabled: boolean;
  // A message being quoted, or null when it is no longer available.
  replyTo?: ReplyPreview | null;
  cancelReply?: () => void;
  conversationId: string;
  enterToSend: boolean;
  disabled?: boolean;
  maxUploadBytes?: number;
  members?: User[];
  draftKey?: string;
  onTyping?: (typing: boolean) => void;
}
const SYNC_TAG = "composer-sync";
const theme = {
  paragraph: "composer-paragraph",
  quote: "composer-quote",
  text: {
    bold: "composer-bold",
    italic: "composer-italic",
    code: "composer-inline-code",
  },
  code: "composer-code",
  link: "composer-link",
};
const message = (error: unknown) =>
  error instanceof Error
    ? error.message
    : "Something went wrong. Please try again.";

export default function Composer(props: ComposerProps) {
  const initial = useMemo(() => {
    const draft: Draft = readDraft(props.draftKey) ?? {
      markdown: "",
      mode: "rich",
    };
    const editorState =
      draft.mode === "rich" && draft.markdown
        ? visualState(draft.markdown)
        : undefined;
    return {
      draft:
        draft.markdown && !editorState
          ? { ...draft, mode: "raw" as const }
          : draft,
      editorState,
    };
  }, [props.draftKey, props.conversationId]);
  return (
    <LexicalComposer
      key={props.draftKey ?? props.conversationId}
      initialConfig={{
        namespace: "omnichat-composer",
        nodes: composerNodes,
        editorState: initial.editorState,
        theme,
        onError: (error) => {
          throw error;
        },
      }}
    >
      <ComposerEditor {...props} initialDraft={initial.draft} />
    </LexicalComposer>
  );
}

function ComposerEditor({
  onSend,
  conversationId,
  enterToSend,
  giphyEnabled,
  replyTo,
  cancelReply,
  disabled = false,
  maxUploadBytes,
  draftKey,
  members,
  initialDraft,
  onTyping,
}: ComposerProps & { initialDraft: Draft }) {
  const [editor] = useLexicalComposerContext();
  const [{ mode, markdown }, setDraft] = useState(initialDraft);
  const [temporary, setTemporary] = useState(false);
  const notify = useRef(onTyping);
  useLayoutEffect(() => {
    notify.current = onTyping;
  }, [onTyping]);
  const [typing] = useState(() =>
    createTypingIndicator((active) => notify.current?.(active)),
  );
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [gifPicker, setGifPicker] = useState(false);
  const [gif, setGif] = useState<string>();
  const rawInput = useRef<HTMLTextAreaElement>(null);
  const insertionPoint = useRef<RangeSelection | null>(null);
  const [error, setError] = useState<{ message: string; retry?: boolean }>();
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const busy = useRef(false);
  const alive = useRef(true);
  const uploadAbort = useRef<AbortController | null>(null);
  const locked = disabled || sending || uploading;
  const mentions = useMemberPicker(members, locked, rememberSelection, insert);
  const canSend =
    !locked &&
    replyTo !== null &&
    (!!markdown.trim() || attachments.length > 0 || !!gif);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      typing.stop();
      uploadAbort.current?.abort();
    };
  }, [typing]);
  useEffect(() => {
    editor.setEditable(!locked && mode === "rich");
  }, [editor, locked, mode]);
  useEffect(() => {
    if (!replyTo) return;
    if (mode === "raw") rawInput.current?.focus();
    else editor.focus();
  }, [replyTo?.id, mode, editor]);

  function persist(draft: Draft) {
    setDraft(draft);
    setTemporary(!saveDraft(draftKey, draft));
  }
  function edit(source: string, query?: string) {
    if (source === markdown) return;
    persist({ markdown: source, mode });
    mentions.suggest(query);
    if (source.trim()) typing.edit();
    else typing.stop();
  }
  function rememberSelection() {
    editor.getEditorState().read(() => {
      const selection = $getSelection();
      if ($isRangeSelection(selection))
        insertionPoint.current = selection.clone();
    });
  }
  function insert(item: User | string, query?: string) {
    if (!alive.current || busy.current || disabled) return;
    if (mode === "raw") {
      const field = rawInput.current;
      if (!field) return;
      const { selectionStart, selectionEnd } = field;
      if (query !== undefined && rawQuery(field) !== query) return;
      field.focus();
      field.setRangeText(
        typeof item === "string" ? item : mentionMarkdown(item),
        selectionStart - (query === undefined ? 0 : query.length + 1),
        selectionEnd,
        "end",
      );
      edit(field.value);
    } else {
      editor.update(() => {
        const current = $getSelection();
        const saved = insertionPoint.current?.clone();
        const selection =
          query === undefined && saved
            ? saved
            : $isRangeSelection(current)
              ? current
              : (saved ?? $getRoot().selectEnd());
        $setSelection(selection);
        if (typeof item === "string") selection.insertText(item);
        else $insertMention(selection, item, query);
      });
    }
  }
  function switchMode() {
    if (locked) return;
    mentions.close();
    setError(undefined);
    insertionPoint.current = null;
    if (mode === "rich") {
      persist({ markdown: editor.read($markdown), mode: "raw" });
      return;
    }
    const state = visualState(markdown);
    if (!state) {
      setError({
        message:
          "This Markdown cannot be preserved exactly in the visual editor. Keep editing and send it in Markdown mode; your source is unchanged.",
      });
      return;
    }
    editor.setEditorState(state, { tag: SYNC_TAG });
    editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
    persist({ markdown, mode: "rich" });
  }

  async function send() {
    if (disabled || busy.current || replyTo === null) return;
    const text = mode === "raw" ? markdown : editor.read($markdown);
    if (!text.trim() && attachments.length === 0 && !gif) return;
    mentions.close();
    typing.stop();
    busy.current = true;
    setSending(true);
    setError(undefined);
    try {
      await onSend(
        text,
        attachments.map((file) => file.id),
        gif,
      );
      clearSentDraft(draftKey, text);
      if (!alive.current) return;
      insertionPoint.current = null;
      editor.update(() => $getRoot().clear().append($createParagraphNode()), {
        discrete: true,
        tag: SYNC_TAG,
      });
      editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
      setDraft({ mode, markdown: "" });
      setTemporary(false);
      setAttachments([]);
      setGif(undefined);
    } catch (error) {
      if (alive.current) setError({ message: message(error), retry: true });
    } finally {
      busy.current = false;
      if (alive.current) setSending(false);
    }
  }

  async function upload(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    await attach(files);
  }

  async function attach(files: File[]) {
    if (!files.length || busy.current || disabled) return;
    busy.current = true;
    setUploading(true);
    setError(undefined);
    const controller = new AbortController();
    uploadAbort.current = controller;
    const failures: string[] = [];
    try {
      for (const file of files) {
        if (maxUploadBytes && file.size > maxUploadBytes) {
          failures.push(
            `${file.name}: exceeds the ${(maxUploadBytes / 1024 / 1024).toFixed(0)} MB limit.`,
          );
          continue;
        }
        try {
          const body = new FormData();
          body.append("file", file);
          const response = await fetch(
            `/api/conversations/${encodeURIComponent(conversationId)}/uploads`,
            {
              method: "POST",
              credentials: "same-origin",
              body,
              signal: controller.signal,
            },
          );
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || "Upload failed.");
          if (!result.attachment?.id)
            throw new Error("The upload response was incomplete.");
          if (alive.current)
            setAttachments((previous) => [...previous, result.attachment]);
        } catch (error) {
          if (controller.signal.aborted) break;
          failures.push(`${file.name}: ${message(error)}`);
        }
      }
      if (alive.current && failures.length)
        setError({ message: failures.join("\n") });
    } finally {
      busy.current = false;
      if (alive.current) setUploading(false);
    }
  }

  // Pasted images and files, and files dropped on the composer, attach like
  // the ones picked with the paperclip. Pasted text still pastes as text.
  const attachPasted = useEffectEvent((files: File[]) => {
    void attach(namePasted(files));
  });
  const attachDropped = useEffectEvent((files: File[]) => {
    void attach(files);
  });
  useEffect(
    () =>
      mergeRegister(
        editor.registerCommand(
          PASTE_COMMAND,
          (event) => {
            const files = pastedFiles(
              "clipboardData" in event
                ? event.clipboardData
                : "dataTransfer" in event
                  ? event.dataTransfer
                  : null,
            );
            if (!files.length) return false;
            event.preventDefault();
            attachPasted(files);
            return true;
          },
          COMMAND_PRIORITY_HIGH,
        ),
        // Lexical turns a drop of files on the editor into this command.
        editor.registerCommand(
          DRAG_DROP_PASTE,
          (files) => {
            attachDropped(files);
            return true;
          },
          COMMAND_PRIORITY_EDITOR,
        ),
      ),
    [editor],
  );
  const [dropping, setDropping] = useState(false);
  const carriesFiles = (event: DragEvent) =>
    event.dataTransfer.types.includes("Files");

  function addLink() {
    setError(undefined);
    const url = window.prompt(
      "Link URL (https:// or http://). Leave blank to remove a link.",
    );
    if (url === null) return;
    if (!url.trim()) {
      editor.dispatchCommand(TOGGLE_LINK_COMMAND, null);
      return;
    }
    try {
      const parsed = new URL(url);
      if (!["http:", "https:"].includes(parsed.protocol)) throw new Error();
      editor.dispatchCommand(TOGGLE_LINK_COMMAND, parsed.href);
    } catch {
      setError({ message: "Please use a complete http:// or https:// link." });
    }
  }

  function handleShortcut(event: KeyboardEvent) {
    if (
      event.nativeEvent.isComposing ||
      event.nativeEvent.keyCode === 229 ||
      editor.isComposing()
    )
      return;
    mentions.handleKey(event);
    if (
      !event.defaultPrevented &&
      event.key === "Enter" &&
      (enterToSend || event.metaKey || event.ctrlKey) &&
      !event.shiftKey &&
      !event.altKey
    ) {
      // Handle the shortcut before Lexical inserts a paragraph, but only
      // inside the editor: Enter should still activate toolbar controls.
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) void send();
    }
  }

  return (
    <section
      className={`composer${dropping ? " composer-dropping" : ""}`}
      aria-label="Message composer"
      onDragOver={(event) => {
        if (!carriesFiles(event)) return;
        // Take files here rather than letting the browser open them, but
        // not while a message or an upload is on its way.
        event.preventDefault();
        event.dataTransfer.dropEffect = locked ? "none" : "copy";
        setDropping(!locked);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null))
          setDropping(false);
      }}
      onDrop={(event) => {
        setDropping(false);
        // The editor attaches what is dropped on it by itself.
        if (event.defaultPrevented || !carriesFiles(event)) return;
        event.preventDefault();
        if (!locked) void attach(droppedFiles(event.dataTransfer));
      }}
    >
      {replyTo !== undefined && (
        <div className="composer-reply">
          <Reply size={16} />
          {replyTo ? (
            <div>
              <strong>Replying to {replyTo.authorName}</strong>
              <span>{replyTo.excerpt}</span>
            </div>
          ) : (
            <div role="alert">
              Original unavailable. Cancel reply to send separately.
            </div>
          )}
          <button
            type="button"
            aria-label="Cancel reply"
            disabled={sending}
            onClick={cancelReply}
          >
            <X size={17} />
          </button>
        </div>
      )}
      {mentions.panel}
      <div className="composer-editor-wrap" hidden={mode !== "rich"}>
        <RichTextPlugin
          contentEditable={
            <ContentEditable
              {...mentions.editorProps}
              className="composer-editor"
              onBlurCapture={rememberSelection}
              onKeyDownCapture={handleShortcut}
              aria-label="Message"
              aria-multiline="true"
              aria-placeholder="Write a message…"
              placeholder={
                <div className="composer-placeholder">Write a message…</div>
              }
            />
          }
          ErrorBoundary={LexicalErrorBoundary}
        />
      </div>
      {mode === "raw" && (
        <textarea
          {...mentions.editorProps}
          ref={rawInput}
          className="composer-raw"
          onKeyDownCapture={handleShortcut}
          rows={1}
          aria-label="Message Markdown source"
          placeholder="Write a message in Markdown…"
          value={markdown}
          disabled={locked}
          onChange={(event) => edit(event.target.value, rawQuery(event.target))}
          onPaste={(event) => {
            const files = pastedFiles(event.clipboardData);
            if (!files.length) return;
            event.preventDefault();
            void attach(namePasted(files));
          }}
        />
      )}
      <HistoryPlugin />
      <ListPlugin />
      <LinkPlugin />
      <MarkdownShortcutPlugin transformers={composerTransformers} />
      <OnChangePlugin
        ignoreSelectionChange
        ignoreHistoryMergeTagChange={false}
        onChange={(state, _, tags) => {
          if (mode !== "rich" || tags.has(SYNC_TAG)) return;
          state.read(() =>
            edit(
              $markdown(),
              editor.isComposing() ? undefined : $mentionQuery(),
            ),
          );
        }}
      />
      {gifPicker &&
        createPortal(
          <GiphyPicker onPick={setGif} onClose={() => setGifPicker(false)} />,
          document.body,
        )}
      {gif && (
        <div className="pending-gif">
          <GiphyImage id={gif} />
          <button
            type="button"
            aria-label="Remove GIF"
            disabled={locked}
            onClick={() => setGif(undefined)}
          >
            <X size={16} />
          </button>
        </div>
      )}
      {attachments.length > 0 && (
        <ul className="composer-attachments" aria-label="Pending attachments">
          {attachments.map((file) => (
            <li key={file.id}>
              <Paperclip size={14} />
              <span title={file.name}>
                {file.name}
                <small>{Math.max(1, Math.round(file.size / 1024))} KB</small>
              </span>
              <button
                type="button"
                disabled={locked}
                aria-label={`Remove ${file.name}`}
                onClick={() =>
                  setAttachments((previous) =>
                    previous.filter((item) => item.id !== file.id),
                  )
                }
              >
                <X size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p className="composer-error" role="alert">
          {error.message}
          {error.retry && canSend && (
            <button type="button" onClick={() => void send()}>
              Try again
            </button>
          )}
        </p>
      )}
      {temporary && markdown && (
        <p className="composer-status" role="status">
          Storage unavailable. This draft will be lost on reload.
        </p>
      )}
      {uploading && (
        <p className="composer-status" role="status">
          Uploading attachments…
        </p>
      )}
      <div className="composer-toolbar">
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={upload}
          disabled={locked}
          aria-label="Attach files"
        />
        <button
          className="composer-attach"
          type="button"
          aria-label="Attach files"
          title="Attach files"
          disabled={locked}
          onClick={() => fileInput.current?.click()}
        >
          <Paperclip size={19} />
        </button>
        <EmojiButton
          disabled={locked}
          onOpen={rememberSelection}
          // Wait for the emoji dialog to restore focus before moving the caret.
          onPick={(emoji) => requestAnimationFrame(() => insert(emoji))}
        />
        {mentions.button}
        {giphyEnabled && (
          <button
            type="button"
            className="gif-button"
            disabled={locked}
            title="Choose a GIF"
            aria-label="Choose a GIF"
            aria-haspopup="dialog"
            onClick={() => setGifPicker(true)}
          >
            <span>GIF</span>
          </button>
        )}
        <span className="composer-divider" />
        {mode === "rich" ? (
          <FormattingTools disabled={locked} onLink={addLink} />
        ) : (
          <span className="composer-mode-caption">Markdown source</span>
        )}
        <button
          className="composer-mode"
          type="button"
          disabled={locked}
          onClick={switchMode}
          aria-label={
            mode === "rich"
              ? "Switch to Markdown mode"
              : "Switch to visual editor"
          }
        >
          {mode === "rich" ? <SquareM size={17} /> : <Type size={16} />}
          <span>{mode === "rich" ? "Markdown" : "Visual editor"}</span>
        </button>
        <button
          className="composer-send"
          aria-label={sending ? "Sending…" : "Send"}
          type="button"
          aria-keyshortcuts={
            enterToSend
              ? "Enter Control+Enter Meta+Enter"
              : "Control+Enter Meta+Enter"
          }
          disabled={!canSend}
          onClick={() => void send()}
        >
          <span>{sending ? "Sending…" : "Send"}</span>
          {sending ? (
            <LoaderCircle className="composer-spin" size={17} />
          ) : (
            <SendHorizontal size={17} />
          )}
        </button>
      </div>
    </section>
  );
}

function rawQuery(field: HTMLTextAreaElement) {
  if (field.selectionStart === field.selectionEnd)
    return mentionQuery(field.value.slice(0, field.selectionStart));
}

function FormattingTools({
  disabled,
  onLink,
}: {
  disabled: boolean;
  onLink: () => void;
}) {
  const [editor] = useLexicalComposerContext();
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const tools = [
    {
      label: "Bold",
      icon: Bold,
      apply: () => editor.dispatchCommand(FORMAT_TEXT_COMMAND, "bold"),
    },
    {
      label: "Italic",
      icon: Italic,
      apply: () => editor.dispatchCommand(FORMAT_TEXT_COMMAND, "italic"),
    },
    {
      label: "Inline code",
      icon: Code,
      apply: () => editor.dispatchCommand(FORMAT_TEXT_COMMAND, "code"),
    },
    { label: "Add or remove link", icon: Link2, size: 19, apply: onLink },
    null,
    {
      label: "Bullet list",
      icon: List,
      apply: () =>
        editor.dispatchCommand(INSERT_UNORDERED_LIST_COMMAND, undefined),
    },
    {
      label: "Numbered list",
      icon: ListOrdered,
      apply: () =>
        editor.dispatchCommand(INSERT_ORDERED_LIST_COMMAND, undefined),
    },
    {
      label: "Quote",
      icon: Quote,
      apply: () =>
        editor.update(() => {
          const selection = $getSelection();
          if ($isRangeSelection(selection))
            $setBlocksType(selection, () => $createQuoteNode());
        }),
    },
  ];
  return (
    <>
      <button
        type="button"
        className="composer-format-toggle"
        aria-label="Formatting tools"
        title="Formatting tools"
        aria-controls={id}
        aria-expanded={expanded}
        disabled={disabled}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setExpanded(!expanded)}
      >
        <Type size={19} />
      </button>
      <div
        id={id}
        className="composer-format-tools"
        role="group"
        aria-label="Text formatting"
        // Keep the text selection while clicking the formatting controls.
        onMouseDown={(event) => event.preventDefault()}
      >
        {tools.map((tool) => {
          if (!tool) return <span key="divider" className="composer-divider" />;
          const { label, icon: Icon, size, apply } = tool;
          return (
            <button
              key={label}
              type="button"
              title={label}
              aria-label={label}
              disabled={disabled}
              onClick={() => editor.focus(apply)}
            >
              <Icon size={size ?? 16} />
            </button>
          );
        })}
      </div>
    </>
  );
}
