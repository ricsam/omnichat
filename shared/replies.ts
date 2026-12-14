import type { Message, ReplyPreview } from "./types";
import { plainMentions } from "./mentions";

// Always derive the excerpt from the current message, never a saved copy of
// its text. A deletion or edit must also reach replies on other history pages.
export function replyPreview(
  message: Pick<Message, "id" | "markdown" | "giphyId"> & {
    author: { name: string };
  },
): ReplyPreview {
  const text =
    plainMentions(message.markdown).trim().replace(/\s+/g, " ") ||
    (message.giphyId ? "GIF" : "Attachment");
  return {
    id: message.id,
    authorName: message.author.name,
    excerpt: text.length > 160 ? `${text.slice(0, 159)}…` : text,
  };
}
