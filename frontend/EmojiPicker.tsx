import { useEffect, useRef, useState } from "react";
import {
  Apple,
  Car,
  Flag,
  Hand,
  Heart,
  Lightbulb,
  PawPrint,
  Smile,
  Star,
  Trophy,
} from "lucide-react";
import groups from "unicode-emoji-json/data-by-group.json";
import { Modal } from "./ui";
import "./emoji.css";

const icons = [
  Star,
  Smile,
  Hand,
  PawPrint,
  Apple,
  Car,
  Trophy,
  Lightbulb,
  Heart,
  Flag,
];
const all = groups.flatMap((group) => group.emojis);
const popular =
  "👍 ❤️ 😂 🎉 🙌 🔥 👀 ✅ 👏 🚀 💯 🙏 😍 🤔 😅 😭 😄 👋 🥳 💜 💪 🤝 😎 ☕"
    .split(" ")
    .map((emoji) => all.find((item) => item.emoji === emoji)!);
const categories = [{ name: "Popular", emojis: popular }, ...groups];

export default function EmojiPicker({
  title,
  onClose,
  onPick,
}: {
  title: string;
  onClose: () => void;
  onPick: (emoji: string) => void;
}) {
  const [category, setCategory] = useState(0);
  const [search, setSearch] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (matchMedia("(hover: hover)").matches) input.current?.focus();
  }, []);
  const query = search.trim().toLowerCase().replace(/[:_ ]/g, "");
  const emojis = query
    ? all.filter(
        ({ name, emoji }) =>
          emoji === query || name.replaceAll(" ", "").includes(query),
      )
    : categories[category].emojis;
  return (
    <Modal title={title} onClose={onClose}>
      <div className="emoji-picker">
        <input
          ref={input}
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          aria-label="Search emoji"
          placeholder="Search emoji"
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              !e.nativeEvent.isComposing &&
              emojis.length
            )
              onPick(emojis[0].emoji);
          }}
        />
        <div
          className="emoji-categories"
          role="group"
          aria-label="Emoji categories"
        >
          {categories.map(({ name }, index) => {
            const Icon = icons[index];
            return (
              <button
                type="button"
                title={name}
                aria-label={name}
                key={name}
                aria-pressed={!query && category === index}
                onClick={() => {
                  setSearch("");
                  setCategory(index);
                }}
              >
                <Icon size={17} />
              </button>
            );
          })}
        </div>
        <h3>{query ? "Search results" : categories[category].name}</h3>
        <div className="emoji-grid" key={query || category}>
          {emojis.map(({ emoji, name }) => (
            <button
              type="button"
              key={emoji}
              title={name}
              aria-label={`${emoji} ${name}`}
              onClick={() => onPick(emoji)}
            >
              {emoji}
            </button>
          ))}
          {emojis.length === 0 && (
            <p role="status" className="muted">
              No matching emoji
            </p>
          )}
        </div>
      </div>
    </Modal>
  );
}
