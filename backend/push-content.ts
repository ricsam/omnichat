// What an encrypted notification shows: rendered on the server for each
// recipient, encrypted for their phone, never readable by the relay, Apple or
// Google (docs/push-protocol.md).
import { fromMarkdown } from "mdast-util-from-markdown";
import type { Message } from "../shared/types";
import type { PushData } from "./push-providers";
import type { Store } from "./store";

export interface NotificationText {
  title: string;
  body: string;
  // For a ring: the name CallKit and Android's incoming call screen show.
  caller?: string;
}

const MAX_TITLE = 100;
const MAX_BODY = 1000;

/** Cuts at a code point boundary, with an ellipsis. */
export function clip(value: string, max: number) {
  const points = Array.from(value);
  return points.length <= max
    ? value
    : `${points
        .slice(0, max - 1)
        .join("")
        .trimEnd()}…`;
}

type Node = {
  type: string;
  value?: string;
  alt?: string | null;
  children?: Node[];
};
const blocks = new Set([
  "paragraph",
  "heading",
  "code",
  "blockquote",
  "listItem",
  "thematicBreak",
  "html",
  "table",
]);

/** Markdown as one or more plain lines; a mention reads "@Name". */
export function plainText(markdown: string) {
  const lines: string[] = [];
  let line = "";
  const visit = (node: Node) => {
    if (node.type === "text" || node.type === "inlineCode")
      line += node.value ?? "";
    else if (node.type === "break") line += " ";
    else if (node.type === "image") line += node.alt ?? "";
    else if (node.type === "code") line += node.value ?? "";
    node.children?.forEach(visit);
    if (blocks.has(node.type) && line.trim()) {
      lines.push(line.replace(/\s+/g, " ").trim());
      line = "";
    }
  };
  try {
    visit(fromMarkdown(markdown) as Node);
  } catch {
    return markdown.replace(/\s+/g, " ").trim();
  }
  if (line.trim()) lines.push(line.replace(/\s+/g, " ").trim());
  return lines.join("\n");
}

function names(store: Store, ids: string[]) {
  return ids.map((id) => store.getUser(id)?.name || "Former member").join(", ");
}

/** The conversation as the recipient sees it in their sidebar. */
function place(store: Store, conversationId: string, recipientId: string) {
  const row = store.getConversation(conversationId);
  if (!row) return { title: "Omnichat", channel: true, group: true };
  // Someone in several workspaces learns which one it's from.
  const workspace =
    store.workspaceMemberships(recipientId).length > 1
      ? store.getWorkspace(row.workspace_id)?.name
      : undefined;
  const where = workspace ? ` · ${workspace}` : "";
  if (row.kind === "channel")
    return { title: `#${row.name}${where}`, channel: true, group: true };
  const others = store.memberIds(row.id).filter((id) => id !== recipientId);
  return {
    title: `${others.length ? names(store, others) : "Just you"}${where}`,
    channel: false,
    group: others.length > 1,
  };
}

function summary(message: Message) {
  const text = plainText(message.markdown);
  if (text) return text;
  if (message.giphyId) return "GIF";
  const files = message.attachments;
  if (files.length === 1) return `📎 ${files[0].name}`;
  if (files.length > 1) return `📎 ${files.length} files`;
  return "Message";
}

export function notificationText(
  store: Store,
  message: Message,
  recipientId: string,
  kind: PushData["kind"],
): NotificationText {
  const author = message.author.name;
  const where = place(store, message.conversationId, recipientId);
  const thread = message.threadOnly && message.threadRootId;
  const title = thread
    ? where.channel
      ? `Thread in ${where.title}`
      : `Thread with ${where.title}`
    : where.title;
  if (message.huddle) {
    return {
      title: clip(title, MAX_TITLE),
      body: `${author} started a huddle`,
      ...(kind === "ring" && {
        caller: clip(
          where.group ? `Huddle with ${where.title}` : author,
          MAX_TITLE,
        ),
      }),
    };
  }
  // In a one-to-one direct message the title already names the author.
  const text = summary(message);
  return {
    title: clip(title, MAX_TITLE),
    body: clip(where.group ? `${author}: ${text}` : text, MAX_BODY),
  };
}
