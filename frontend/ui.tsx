import { useEffect, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";

export function Brand() {
  return (
    <img
      className="brand"
      src="/identity/omnichat-light.svg"
      width="146"
      height="29"
      alt="Omnichat"
    />
  );
}

export function Avatar({
  name,
  portrait,
  size = "normal",
}: {
  name: string;
  portrait?: number | null;
  size?: "normal" | "small" | number;
}) {
  const pixels = typeof size === "number" ? size : size === "small" ? 26 : 40;
  if (portrait) {
    return (
      <img
        className="avatar"
        alt=""
        width={pixels}
        height={pixels}
        src={`/avatars/portrait-${portrait}.svg`}
      />
    );
  }
  const hash = [...name].reduce((sum, char) => sum + char.charCodeAt(0), 0);
  return (
    <span
      className="avatar initials"
      style={{
        width: pixels,
        height: pixels,
        fontSize: Math.round(pixels * 0.36),
        background: ["#ded6ff", "#bdebdc", "#ffd7bc", "#cde4fc", "#ffd0da"][
          hash % 5
        ],
      }}
      aria-hidden="true"
    >
      {name
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .map((part) => [...part][0])
        .join("")
        .toUpperCase()}
    </span>
  );
}

// Use a native modal for both drawers and dialogs to contain focus and restore it
// to the triggering control on close.
export function Dialog({
  label,
  className,
  children,
  onClose,
}: {
  label: string;
  className: string;
  children: ReactNode;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={label}
      className={className}
      onCancel={onClose}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom
        )
          onClose();
      }}
    >
      {children}
    </dialog>
  );
}

export function Modal({
  title,
  subtitle,
  onClose,
  children,
  wide = false,
}: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <Dialog
      label={title}
      className={`modal ${wide ? "modal-wide" : ""}`}
      onClose={onClose}
    >
      <div className="modal-heading">
        <div>
          {subtitle && <span className="muted">{subtitle}</span>}
          <h2>{title}</h2>
        </div>
        <button
          className="icon-button"
          aria-label="Close dialog"
          onClick={onClose}
        >
          <X size={20} />
        </button>
      </div>
      {children}
    </Dialog>
  );
}
export function ErrorNotice({ message }: { message: string }) {
  return message ? (
    <div className="error-notice" role="alert">
      {message}
    </div>
  ) : null;
}

// Deleting something with its history asks for its name, as Slack does.
export function TypedConfirmation({
  title,
  description,
  expected,
  label,
  action,
  busy,
  error,
  onConfirm,
  onCancel,
}: {
  title: string;
  description: string;
  // What the person types to confirm, such as the name.
  expected: string;
  label: string;
  action: string;
  busy: boolean;
  error?: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState("");
  const matches = text.trim() === expected;
  return (
    <form
      className="typed-confirmation"
      onSubmit={(event) => {
        event.preventDefault();
        if (matches && !busy) onConfirm();
      }}
    >
      <h3>{title}</h3>
      <p className="muted">{description}</p>
      <ErrorNotice message={error ?? ""} />
      <label>
        {label}
        <input
          autoFocus
          autoComplete="off"
          spellCheck={false}
          placeholder={expected}
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      </label>
      <div className="form-actions">
        <button type="button" className="secondary" onClick={onCancel}>
          Cancel
        </button>
        <button className="primary destructive" disabled={busy || !matches}>
          {action}
        </button>
      </div>
    </form>
  );
}
export function useMedia(query: string) {
  const [matches, setMatches] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const media = matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [query]);
  return matches;
}
