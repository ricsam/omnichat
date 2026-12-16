// Channel names follow Slack: lowercase letters, numbers, hyphens and
// underscores, unique in their workspace. Names from before these rules stay
// as they were until someone renames the channel.
export const CHANNEL_NAME_MAX = 80;
export const TOPIC_MAX = 250;
export const DESCRIPTION_MAX = 1000;
export const WORKSPACE_DESCRIPTION_MAX = 500;

const allowed = /^[\p{Ll}\p{Lo}\p{Lm}\p{M}\p{Nd}_-]+$/u;

/** Turns what someone types into a channel name, as they type it. */
export function channelNameInput(text: string) {
  return Array.from(
    text
      .toLowerCase()
      .replace(/\s/g, "-")
      .replace(/[^\p{Ll}\p{Lo}\p{Lm}\p{M}\p{Nd}_-]/gu, ""),
  )
    .slice(0, CHANNEL_NAME_MAX)
    .join("");
}

/** Why a channel name can't be used, or null when it can. */
export function channelNameProblem(name: string): string | null {
  if (!name) return "Enter a channel name.";
  if (Array.from(name).length > CHANNEL_NAME_MAX)
    return `Channel names can have at most ${CHANNEL_NAME_MAX} characters.`;
  if (!allowed.test(name))
    return "Use lowercase letters, numbers, hyphens and underscores.";
  return null;
}
