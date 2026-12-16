import { useEffect, useState } from "react";

// Keep personal preferences separate on shared browsers. Blocked storage
// shouldn't prevent a setting from working for the current session.
export function usePreference(
  userId: string,
  name: string,
  fallback: boolean,
): readonly [boolean, (next: boolean) => void];
export function usePreference(
  userId: string,
  name: string,
  fallback: string,
): readonly [string, (next: string) => void];
export function usePreference(
  userId: string,
  name: string,
  fallback: boolean | string,
): readonly [boolean | string, (next: never) => void] {
  const key = `omnichat.${userId}.${name}`;
  function read() {
    try {
      const stored = localStorage.getItem(key);
      if (typeof fallback === "string") {
        if (stored !== null) return stored;
      } else if (stored === "true" || stored === "false")
        return stored === "true";
    } catch {
      // Storage is unavailable.
    }
    return fallback;
  }
  const [value, setValue] = useState(read);
  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key === key || event.key === null) setValue(read());
    }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [key, fallback]);
  function change(next: boolean | string) {
    setValue(next);
    try {
      localStorage.setItem(key, String(next));
    } catch {
      // Keep using the in-memory preference.
    }
  }
  return [value, change] as const;
}
