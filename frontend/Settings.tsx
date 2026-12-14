import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  Check,
  ChevronDown,
  KeyRound,
  LogOut,
  Monitor,
  Moon,
  Sun,
  Volume2,
} from "lucide-react";
import type { useNotificationSounds } from "./sounds";
import type { User } from "../shared/types";
import { api, errorMessage, json } from "./api";
import { Avatar, ErrorNotice, Modal } from "./ui";
import { setAppearance, useAppearance } from "./theme";

const themes = [
  { id: "light", label: "Light", Icon: Sun },
  { id: "dark", label: "Dark", Icon: Moon },
  { id: "system", label: "System", Icon: Monitor },
] as const;

export default function Settings({
  user,
  enterToSend,
  onEnterToSend,
  focusKeyboard,
  dndUntil,
  preferences,
  sounds,
  onClose,
  onLogout,
  onUser,
}: {
  user: User;
  enterToSend: boolean;
  onEnterToSend: (value: boolean) => void;
  focusKeyboard: boolean;
  dndUntil: string | null;
  preferences: (until: string | null) => Promise<void>;
  sounds: ReturnType<typeof useNotificationSounds>["settings"];
  onClose: () => void;
  onLogout: () => void;
  onUser: (user: User) => void;
}) {
  const appearance = useAppearance();
  const shortcut = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focusKeyboard) shortcut.current?.focus();
  }, [focusKeyboard]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function changePortrait(portrait: number | null) {
    setBusy(true);
    setError("");
    try {
      const result = await api<{ user: User }>(
        "/me/portrait",
        json("PATCH", { portrait }),
      );
      onUser(result.user);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title="Settings" onClose={onClose}>
      <div className="account-summary">
        <Avatar name={user.name} portrait={user.portrait} size={52} />
        <div>
          <h3>{user.name}</h3>
          <span className="muted">{user.email}</span>
        </div>
      </div>
      <fieldset className="settings-group">
        <legend>Appearance</legend>
        <div className="appearance-options">
          {themes.map(({ id, label, Icon }) => (
            <label key={id}>
              <input
                className="sr-only"
                type="radio"
                name="appearance"
                checked={id === appearance}
                onChange={() => setAppearance(id)}
              />
              <Icon size={17} />
              {label}
            </label>
          ))}
        </div>
        <p className="muted">
          Applies to this browser. System follows your device.
        </p>
      </fieldset>
      <fieldset className="settings-group">
        <legend>Keyboard</legend>
        <div className="appearance-options">
          {[false, true].map((plain) => (
            <label key={String(plain)}>
              <input
                ref={plain === enterToSend ? shortcut : null}
                className="sr-only"
                type="radio"
                name="send-shortcut"
                checked={plain === enterToSend}
                onChange={() => onEnterToSend(plain)}
              />
              {plain ? "Enter" : "⌘ / Ctrl + Enter"}
            </label>
          ))}
        </div>
        <p className="muted">
          Press {enterToSend ? "Enter" : "⌘ / Ctrl + Enter"} to send. Use{" "}
          {enterToSend ? "Shift + Enter" : "Enter"} for a new line.
        </p>
      </fieldset>
      <fieldset className="settings-group">
        <legend>Notifications</legend>
        <label className="dnd-setting">
          Do not disturb
          <select
            value={dndUntil ? "active" : "off"}
            onChange={(e) => {
              const value = e.target.value;
              const until =
                value === "off"
                  ? null
                  : new Date(Date.now() + Number(value) * 60_000).toISOString();
              void preferences(until).catch((e) => setError(errorMessage(e)));
            }}
          >
            <option value="off">
              {dndUntil ? "Resume notifications" : "Off"}
            </option>
            {dndUntil && (
              <option value="active" disabled>
                Paused until{" "}
                {new Date(dndUntil).toLocaleString([], {
                  weekday: "short",
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </option>
            )}
            <option value="30">For 30 minutes</option>
            <option value="60">For 1 hour</option>
            <option value="240">For 4 hours</option>
            <option value="1440">For 24 hours</option>
          </select>
          <span className="field-help">
            Pause sounds and mobile alerts on all devices.
          </span>
        </label>
        <h3 className="sound-heading">Notification sounds</h3>
        {(["messages", "huddles"] as const).map((kind) => {
          const [enabled, change] = sounds[kind];
          const label = kind === "messages" ? "New messages" : "Huddle starts";
          return (
            <div key={kind} className="sound-setting">
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => change(e.target.checked)}
                />
                {label}
              </label>
              <button
                type="button"
                className="text-button"
                aria-label={`Preview ${label.toLowerCase()} sound`}
                onClick={() => sounds.play(kind)}
              >
                <Volume2 size={16} /> Preview
              </button>
            </div>
          );
        })}
        <p className="muted">
          For other people’s activity in this browser. Interact with the page
          first to enable audio.
        </p>
      </fieldset>
      <fieldset className="settings-group" disabled={busy}>
        <legend>Profile picture</legend>
        <div className="portraits">
          {[null, 1, 2, 3, 4, 5, 6].map((portrait) => {
            const selected = (user.portrait ?? null) === portrait;
            const label = portrait ? `Portrait ${portrait}` : "Use initials";
            return (
              <button
                key={label}
                type="button"
                title={label}
                aria-label={label}
                aria-pressed={selected}
                onClick={() => {
                  if (!selected) void changePortrait(portrait);
                }}
              >
                <Avatar name={user.name} portrait={portrait} size={42} />
                {selected && (
                  <span>
                    <Check size={11} strokeWidth={3} />
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <p className="muted" role="status">
          {busy ? "Saving picture…" : "Visible to everyone in your workspace."}
        </p>
      </fieldset>
      <ErrorNotice message={error} />
      <PasswordSettings />
      <button
        className="text-button danger sign-out"
        onClick={() =>
          void api("/auth/logout", json("POST"))
            .then(onLogout)
            .catch((e) => setError(errorMessage(e)))
        }
      >
        <LogOut size={17} />
        Sign out
      </button>
    </Modal>
  );
}

function PasswordSettings() {
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [busy, setBusy] = useState(false);
  async function change(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setError("");
    setSuccess("");
    setBusy(true);
    try {
      await api(
        "/me/password",
        json("POST", {
          currentPassword: data.get("currentPassword"),
          password: data.get("password"),
        }),
      );
      setSuccess("Password changed. Other sessions have been signed out.");
      form.reset();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="password-settings">
      <summary>
        <KeyRound size={17} />
        Change local password
        <ChevronDown size={16} />
      </summary>
      <form onSubmit={change}>
        <p className="muted">
          For local accounts. Your identity provider manages SSO passwords.
        </p>
        <label>
          Current password
          <input
            type="password"
            name="currentPassword"
            required
            autoComplete="current-password"
          />
        </label>
        <label>
          New password
          <input
            type="password"
            name="password"
            minLength={12}
            maxLength={128}
            required
            autoComplete="new-password"
          />
        </label>
        <ErrorNotice message={error} />
        {success && (
          <p role="status" className="success-notice">
            {success}
          </p>
        )}
        <button className="primary" disabled={busy}>
          Change password
        </button>
      </form>
    </details>
  );
}
