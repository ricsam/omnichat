import { useSyncExternalStore } from "react";

export type Appearance = "light" | "dark" | "system";
const key = "omnichat.appearance";
const prefersDark = window.matchMedia("(prefers-color-scheme: dark)");
const subscribers = new Set<() => void>();
let preference: Appearance = "system";

function readPreference(): Appearance {
  try {
    const value = localStorage.getItem(key);
    if (value === "light" || value === "dark") return value;
  } catch {
    // Storage can be blocked even in an authenticated session.
  }
  return "system";
}

function apply(value: Appearance) {
  preference = value;
  const dark = value === "system" ? prefersDark.matches : value === "dark";
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", dark ? "#191925" : "#ffffff");
  subscribers.forEach((notify) => notify());
}

// Run before React mounts, including while the session is being restored.
apply(readPreference());
prefersDark.addEventListener("change", () => {
  if (preference === "system") apply("system");
});
window.addEventListener("storage", (event) => {
  if (event.key === key || event.key === null) apply(readPreference());
});

export function setAppearance(value: Appearance) {
  apply(value);
  try {
    localStorage.setItem(key, value);
  } catch {
    // Keep using this choice in memory for the current page.
  }
}

function subscribe(notify: () => void) {
  subscribers.add(notify);
  return () => subscribers.delete(notify);
}
export function useAppearance() {
  return useSyncExternalStore(subscribe, () => preference);
}
