import type { User } from "../shared/types";

// Compare text the way people type it: ignoring case and accents.
export const fold = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();

// People whose name or email contains every word of the query. Names that
// start with it come first, then names with a word that does, keeping the
// directory's order otherwise.
export function findPeople<T extends Pick<User, "name" | "email">>(
  people: readonly T[],
  query: string,
): T[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return [...people];
  const rank = (person: T) => {
    const name = fold(person.name);
    if (name.startsWith(words[0])) return 0;
    if (name.split(/\s+/).some((part) => part.startsWith(words[0]))) return 1;
    return 2;
  };
  return people
    .filter((person) => {
      const text = `${fold(person.name)} ${fold(person.email)}`;
      return words.every((word) => text.includes(word));
    })
    .map((person, index) => ({ person, index, rank: rank(person) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ person }) => person);
}
