import {
  $convertFromMarkdownString,
  $convertToMarkdownString,
  TRANSFORMERS,
  type TextMatchTransformer,
} from "@lexical/markdown";
import { HeadingNode, QuoteNode } from "@lexical/rich-text";
import { ListNode, ListItemNode } from "@lexical/list";
import { LinkNode, AutoLinkNode, $isLinkNode } from "@lexical/link";
import { CodeNode, CodeHighlightNode, $isCodeNode } from "@lexical/code";
import {
  $create,
  $getSelection,
  $getState,
  $isRangeSelection,
  $isTextNode,
  $setState,
  createEditor,
  createState,
  TextNode,
  type EditorConfig,
  type RangeSelection,
} from "lexical";
import type { User } from "../shared/types";
import { mentionId } from "../shared/mentions";

type Member = Pick<User, "name" | "id">;

// The display label must never close the link, introduce new Markdown, or
// disguise another target. The member ID, not this label, is authoritative.
function mentionLabel(name: string) {
  return (
    name
      .replace(/[[\]\\`*_~<>\s\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu, " ")
      .trim() || "Member"
  );
}

export function mentionMarkdown({ name, id }: Member) {
  return `@[${mentionLabel(name)}](mention:${id})`;
}

// A mention is one visible @name token, not an editable link with a hidden
// destination that could be left behind when the user erases the name.
const memberId = createState("memberId", {
  parse: (value) =>
    typeof value === "string" ? mentionId(`mention:${value}`) : undefined,
});
class MentionNode extends TextNode {
  $config() {
    return this.config("mention", {
      extends: TextNode,
      stateConfigs: [memberId],
    });
  }
  createDOM(config: EditorConfig) {
    const element = super.createDOM(config);
    element.classList.add("composer-mention");
    return element;
  }
  isTextEntity() {
    return true;
  }
}

function $mentionNode({ name, id }: Member, format: number) {
  const node = $create(MentionNode)
    .setTextContent(`@${mentionLabel(name)}`)
    .setMode("token")
    .setFormat(format);
  return $setState(node, memberId, id);
}

const mentionPattern =
  /@\[([^\[\]\n]+)\]\(mention:([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\)/i;
const mention: TextMatchTransformer = {
  type: "text-match",
  dependencies: [MentionNode],
  importRegExp: mentionPattern,
  trigger: ")",
  regExp: new RegExp(mentionPattern.source + "$", "i"),
  replace: (node, [, name, id]) => {
    node.replace($mentionNode({ name, id }, node.getFormat()));
  },
  export: (node, _, exportFormat) => {
    if (!(node instanceof MentionNode)) return null;
    const id = $getState(node, memberId);
    if (!id) return null;
    const name = node.getTextContent().slice(1);
    return exportFormat(node, mentionMarkdown({ name, id }));
  },
};

// Only offer completions for an explicit @ at a word boundary, not emails.
export function mentionQuery(beforeCaret: string) {
  return /(?:^|[\s([{])@([\p{L}\p{M}\p{N}.'_-]{0,64})$/u.exec(beforeCaret)?.[1];
}

export function $mentionQuery() {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) return;
  const node = selection.anchor.getNode();
  if (
    !$isTextNode(node) ||
    node.isToken() ||
    node.hasFormat("code") ||
    $isLinkNode(node.getParent()) ||
    $isCodeNode(node.getParent())
  )
    return;
  return mentionQuery(node.getTextContent().slice(0, selection.anchor.offset));
}

export function $insertMention(
  selection: RangeSelection,
  member: Member,
  query?: string,
) {
  if (query !== undefined) {
    if ($mentionQuery() !== query) return;
    const { anchor } = selection;
    anchor.set(anchor.key, anchor.offset - query.length - 1, "text");
  }
  selection.insertNodes([$mentionNode(member, selection.format)]);
}

export const composerNodes = [
  HeadingNode,
  QuoteNode,
  ListNode,
  ListItemNode,
  LinkNode,
  AutoLinkNode,
  CodeNode,
  CodeHighlightNode,
  MentionNode,
];

// Try mentions before Lexical's generic link transformer.
export const composerTransformers = [mention, ...TRANSFORMERS];
export const $markdown = () => $convertToMarkdownString(composerTransformers);

// Use the very state we validated, both on restore and for mode changes.
// Never silently reinterpret a draft the visual editor cannot round-trip.
export function visualState(markdown: string) {
  if (
    /!\[[^\]]*\]\(|^\s*<|^\s*\[[^\]]+\]:|^\s*[-*+]\s+\[[ xX]\]|^\s*\|.*\|\s*$|^\s*[-*_]{3,}\s*$|~~/m.test(
      markdown,
    )
  )
    return;
  try {
    const probe = createEditor({
      namespace: "markdown-roundtrip",
      nodes: composerNodes,
      onError: (error) => {
        throw error;
      },
    });
    probe.update(
      () => $convertFromMarkdownString(markdown, composerTransformers),
      {
        discrete: true,
      },
    );
    const state = probe.getEditorState();
    if (!state.isEmpty() && state.read($markdown) === markdown) return state;
  } catch {
    // The unmodified Markdown source is still editable and sendable.
  }
}
