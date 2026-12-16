import {
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { Dialog, useMedia } from "./ui";
import "./side-panel.css";

// The narrowest and widest a panel can be dragged (see side-panel.css). The
// conversation beside it keeps room of its own, so the panel may end up
// narrower than its stored width while the window is small.
export const PANEL_MIN = 300;
export const PANEL_MAX = 900;
const STEP = 24;

export const clampWidth = (width: number, max = PANEL_MAX) =>
  Math.round(Math.min(Math.max(width, PANEL_MIN), Math.max(max, PANEL_MIN)));

function readWidth(key: string) {
  try {
    const stored = Number(localStorage.getItem(key));
    return stored ? clampWidth(stored) : null;
  } catch {
    return null; // Storage is unavailable.
  }
}
function saveWidth(key: string, width: number | null) {
  try {
    if (width === null) localStorage.removeItem(key);
    else localStorage.setItem(key, String(width));
  } catch {
    // Keep the width for this session only.
  }
}

interface PanelProps {
  // The panel's accessible name, such as "Thread".
  label: string;
  // Which panel this is: each remembers its own width per account.
  name: "thread" | "details";
  userId: string;
  className: string;
  // Classes for the full-screen sheet used on small screens instead.
  sheetClassName: string;
  onClose: () => void;
  children: ReactNode | ((docked: boolean) => ReactNode);
}

// A panel beside the conversation, such as a thread or the conversation's
// details. It doesn't cover or block the conversation: both stay usable, and
// dragging its edge (or the arrow keys on it) resizes it. Small screens have
// no room beside the conversation, so there it opens as a sheet over it.
export default function SidePanel(props: PanelProps) {
  const sheet = useMedia("(max-width: 800px)");
  const content =
    typeof props.children === "function"
      ? props.children(!sheet)
      : props.children;
  return sheet ? (
    <Dialog
      label={props.label}
      className={props.sheetClassName}
      onClose={props.onClose}
    >
      {content}
    </Dialog>
  ) : (
    <DockedPanel {...props}>{content}</DockedPanel>
  );
}

function DockedPanel({
  label,
  name,
  userId,
  className,
  onClose,
  children,
}: PanelProps & { children: ReactNode }) {
  const panel = useRef<HTMLElement>(null);
  const key = `omnichat.${userId}.${name}PanelWidth`;
  const [width, setWidth] = useState(() => readWidth(key));
  const [shown, setShown] = useState<number>();
  const [dragging, setDragging] = useState(false);
  // Hand focus back to whatever opened the panel when it closes, unless the
  // person has moved on to something else in the meantime.
  useLayoutEffect(() => {
    const opener = document.activeElement;
    const element = panel.current;
    return () => {
      const active = document.activeElement;
      if (
        opener instanceof HTMLElement &&
        opener !== document.body &&
        opener.isConnected &&
        !element?.contains(opener) &&
        (!active || active === document.body || element?.contains(active))
      )
        opener.focus({ preventScroll: true });
    };
  }, []);
  // The width the layout actually gives the panel, for the resize handle.
  useLayoutEffect(() => {
    const element = panel.current;
    if (!element) return;
    const observer = new ResizeObserver(() =>
      setShown(Math.round(element.getBoundingClientRect().width)),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // How wide the panel may grow while the conversation beside it keeps the
  // room side-panel.css reserves for it.
  function widest() {
    const workspace = panel.current?.parentElement;
    if (!workspace) return PANEL_MAX;
    const reserved =
      parseFloat(
        getComputedStyle(workspace).getPropertyValue("--conversation-min"),
      ) || 0;
    const nav = workspace.querySelector(":scope > .nav");
    return clampWidth(
      workspace.clientWidth -
        (nav?.getBoundingClientRect().width ?? 0) -
        reserved,
    );
  }
  function resize(next: number | null) {
    const value = next === null ? null : clampWidth(next, widest());
    setWidth(value);
    saveWidth(key, value);
  }
  function drag(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !panel.current) return;
    event.preventDefault();
    const handle = event.currentTarget;
    const start = event.clientX;
    const from = panel.current.getBoundingClientRect().width;
    const max = widest();
    let latest = from;
    handle.setPointerCapture(event.pointerId);
    setDragging(true);
    const move = (moved: globalThis.PointerEvent) => {
      // The panel is on the right: dragging its edge left widens it.
      latest = clampWidth(from + start - moved.clientX, max);
      setWidth(latest);
    };
    const end = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
      setDragging(false);
      saveWidth(key, Math.round(latest));
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  }
  function keys(event: KeyboardEvent<HTMLDivElement>) {
    const current = panel.current?.getBoundingClientRect().width ?? 0;
    const step = event.shiftKey ? STEP * 4 : STEP;
    const next = {
      ArrowLeft: current + step,
      ArrowRight: current - step,
      Home: PANEL_MIN,
      End: PANEL_MAX,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    resize(next);
  }

  return (
    <aside
      ref={panel}
      aria-label={label}
      className={`side-panel ${className}${dragging ? " side-panel-dragging" : ""}`}
      style={width ? ({ flexBasis: width } as CSSProperties) : undefined}
      onKeyDown={(event) => {
        // Escape closes the panel, unless something inside handled it, or it
        // came from a picker that only belongs to the panel in React's tree.
        if (
          event.key === "Escape" &&
          !event.defaultPrevented &&
          event.currentTarget.contains(event.target as Node)
        ) {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <div
        className="side-panel-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label={`Resize ${label.toLowerCase()} panel`}
        aria-valuemin={PANEL_MIN}
        aria-valuemax={PANEL_MAX}
        aria-valuenow={shown ?? width ?? undefined}
        title="Drag to resize. Double-click to reset."
        tabIndex={0}
        onPointerDown={drag}
        onKeyDown={keys}
        onDoubleClick={() => resize(null)}
      />
      {children}
    </aside>
  );
}
