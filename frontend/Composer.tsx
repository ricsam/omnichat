import {
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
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
import {
  $convertFromMarkdownString,
  $convertToMarkdownString,
  TRANSFORMERS,
} from "@lexical/markdown";
import { HeadingNode, QuoteNode, $createQuoteNode } from "@lexical/rich-text";
import {
  ListNode,
  ListItemNode,
  INSERT_UNORDERED_LIST_COMMAND,
  INSERT_ORDERED_LIST_COMMAND,
} from "@lexical/list";
import { LinkNode, AutoLinkNode, TOGGLE_LINK_COMMAND } from "@lexical/link";
import { CodeNode, CodeHighlightNode } from "@lexical/code";
import {
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $setSelection,
  type RangeSelection,
  createEditor,
  FORMAT_TEXT_COMMAND,
  CLEAR_HISTORY_COMMAND,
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
import type { Attachment, ReplyPreview } from "../shared/types";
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
  replyTo?: ReplyPreview | null;
  cancelReply: () => void;
  conversationId: string;
  enterToSend: boolean;
  disabled?: boolean;
  maxUploadBytes?: number;
}
const nodes = [
  HeadingNode,
  QuoteNode,
  ListNode,
  ListItemNode,
  LinkNode,
  AutoLinkNode,
  CodeNode,
  CodeHighlightNode,
];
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
  return (
    <LexicalComposer
      key={props.conversationId}
      initialConfig={{
        namespace: "omnichat-composer",
        nodes,
        theme,
        onError: (error) => {
          throw error;
        },
      }}
    >
      <ComposerEditor {...props} />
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
}: ComposerProps) {
  const [editor] = useLexicalComposerContext();
  const [mode, setMode] = useState<"rich" | "raw">("rich");
  const [markdown, setMarkdown] = useState("");
  const [raw, setRaw] = useState("");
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
  const canSend =
    !locked &&
    replyTo !== null &&
    (!!(mode === "raw" ? raw : markdown).trim() ||
      attachments.length > 0 ||
      !!gif);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      uploadAbort.current?.abort();
    };
  }, []);
  useEffect(() => {
    editor.setEditable(!locked && mode === "rich");
  }, [editor, locked, mode]);
  useEffect(() => {
    if (!replyTo) return;
    if (mode === "raw") rawInput.current?.focus();
    else editor.focus();
  }, [replyTo?.id, mode, editor]);

  function rememberSelection() {
    editor.getEditorState().read(() => {
      const selection = $getSelection();
      insertionPoint.current = $isRangeSelection(selection)
        ? selection.clone()
        : null;
    });
  }
  function insertEmoji(emoji: string) {
    // Wait for the picker to restore focus before restoring the caret.
    requestAnimationFrame(() => {
      if (!alive.current || busy.current) return;
      if (mode === "raw") {
        const field = rawInput.current!;
        field.focus();
        field.setRangeText(
          emoji,
          field.selectionStart,
          field.selectionEnd,
          "end",
        );
        setRaw(field.value);
      } else {
        editor.update(() => {
          const selection = insertionPoint.current ?? $getRoot().selectEnd();
          $setSelection(selection);
          selection.insertText(emoji);
        });
      }
    });
  }
  const readMarkdown = () =>
    editor.getEditorState().read(() => $convertToMarkdownString(TRANSFORMERS));

  function switchMode() {
    if (locked) return;
    setError(undefined);
    if (mode === "rich") {
      setRaw(readMarkdown());
      setMode("raw");
      return;
    }
    // Never silently reinterpret Markdown that Lexical cannot round-trip exactly.
    // This deliberately errs on the side of retaining the raw source.
    try {
      const probe = createEditor({
        namespace: "markdown-roundtrip",
        nodes,
        onError: (error) => {
          throw error;
        },
      });
      probe.update(() => $convertFromMarkdownString(raw, TRANSFORMERS), {
        discrete: true,
      });
      const roundtrip = probe
        .getEditorState()
        .read(() => $convertToMarkdownString(TRANSFORMERS));
      const unsupported =
        /!\[[^\]]*\]\(|^\s*<|^\s*\[[^\]]+\]:|^\s*[-*+]\s+\[[ xX]\]|^\s*\|.*\|\s*$|^\s*[-*_]{3,}\s*$|~~/m.test(
          raw,
        );
      if (unsupported || roundtrip !== raw) {
        setError({
          message:
            "This Markdown cannot be preserved exactly in the visual editor. Keep editing and send it in Markdown mode; your source is unchanged.",
        });
        return;
      }
      editor.update(() => $convertFromMarkdownString(raw, TRANSFORMERS), {
        discrete: true,
      });
      editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
      setMarkdown(raw);
      setMode("rich");
    } catch {
      setError({
        message:
          "This Markdown cannot be opened in the visual editor. Your source is unchanged; you can send it from Markdown mode.",
      });
    }
  }

  async function send() {
    if (disabled || busy.current || replyTo === null) return;
    const text = mode === "raw" ? raw : readMarkdown();
    if (!text.trim() && attachments.length === 0 && !gif) return;
    busy.current = true;
    setSending(true);
    setError(undefined);
    try {
      await onSend(
        text,
        attachments.map((file) => file.id),
        gif,
      );
      if (!alive.current) return;
      editor.update(() => $getRoot().clear(), { discrete: true });
      editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
      setRaw("");
      setMarkdown("");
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
      event.key === "Enter" &&
      (enterToSend || event.metaKey || event.ctrlKey) &&
      !event.shiftKey &&
      !event.altKey &&
      !event.nativeEvent.isComposing &&
      event.nativeEvent.keyCode !== 229 &&
      !editor.isComposing()
    ) {
      // Handle the shortcut before Lexical inserts a paragraph, but only
      // inside the editor: Enter should still activate toolbar controls.
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) void send();
    }
  }

  return (
    <section className="composer" aria-label="Message composer">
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
      <div className="composer-editor-wrap" hidden={mode !== "rich"}>
        <RichTextPlugin
          contentEditable={
            <ContentEditable
              className="composer-editor"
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
          ref={rawInput}
          className="composer-raw"
          onKeyDownCapture={handleShortcut}
          rows={1}
          aria-label="Message Markdown source"
          placeholder="Write a message in Markdown…"
          value={raw}
          disabled={locked}
          onChange={(event) => setRaw(event.target.value)}
        />
      )}
      <HistoryPlugin />
      <ListPlugin />
      <LinkPlugin />
      <MarkdownShortcutPlugin transformers={TRANSFORMERS} />
      <OnChangePlugin
        ignoreSelectionChange
        onChange={(state) =>
          state.read(() => setMarkdown($convertToMarkdownString(TRANSFORMERS)))
        }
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
          onPick={insertEmoji}
        />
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
