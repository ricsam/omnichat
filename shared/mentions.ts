// The user ID, not the label, is authoritative. Only real Markdown links
// in a conversation with this user are indexed as mentions by the server.
export const mentionId = (url: string) =>
  /^mention:([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i
    .exec(url)?.[1]
    ?.toLowerCase();

export const plainMentions = (markdown: string) =>
  markdown.replace(/@\[([^\[\]\n]{1,120})\]\(mention:[a-f0-9-]{36}\)/gi, "@$1");
