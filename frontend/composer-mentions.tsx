import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { AtSign, X } from "lucide-react";
import type { User } from "../shared/types";
import { mentionId } from "../shared/mentions";
import { Avatar } from "./ui";

interface Picker {
  search: string;
  manual: boolean;
  active: number;
  // The text after the @ in the editor, independent of the search input.
  replace?: string;
}

export function useMemberPicker(
  members: User[] | undefined,
  locked: boolean,
  rememberSelection: () => void,
  insert: (member: User, query?: string) => void,
) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [picker, setPicker] = useState<Picker>();
  const query = picker?.search.trim().toLowerCase();
  const options =
    picker && !locked
      ? (members?.filter(
          (user) =>
            !user.disabled &&
            mentionId(`mention:${user.id}`) &&
            (!query ||
              user.name.toLowerCase().includes(query) ||
              user.email.toLowerCase().includes(query)),
        ) ?? [])
      : [];
  const open = !!picker && !locked && (picker.manual || options.length > 0);
  const active = Math.min(picker?.active ?? -1, options.length - 1);
  const controls = {
    "aria-autocomplete": "list" as const,
    "aria-controls": id,
    "aria-activedescendant": active < 0 ? undefined : `${id}-${active}`,
  };
  useEffect(() => {
    if (active >= 0)
      document
        .getElementById(`${id}-${active}`)
        ?.scrollIntoView({ block: "nearest" });
  }, [id, active, query]);

  function close() {
    setPicker(undefined);
  }
  function dismiss() {
    close();
    if (picker?.manual) trigger.current?.focus();
  }
  function suggest(replace?: string) {
    // Merely typing a name must never turn Enter-to-send into a ping. Inline
    // results require explicit selection by arrow key or click/tap.
    if (members?.length && replace !== undefined)
      setPicker({ manual: false, search: replace, replace, active: -1 });
    else close();
  }
  function choose(member: User) {
    close();
    insert(member, picker?.replace);
  }
  function handleKey(event: KeyboardEvent) {
    if (
      !picker ||
      event.nativeEvent.isComposing ||
      event.nativeEvent.keyCode === 229
    )
      return;
    const modified =
      event.altKey || event.shiftKey || event.ctrlKey || event.metaKey;
    if (event.key === "Escape" && open) {
      dismiss();
    } else if (
      options.length &&
      !modified &&
      (event.key === "ArrowDown" || event.key === "ArrowUp")
    ) {
      const next =
        event.key === "ArrowDown"
          ? active + 1
          : (active <= 0 ? options.length : active) - 1;
      setPicker({ ...picker, active: next % options.length });
    } else if (event.key === "Enter" && active >= 0 && !modified) {
      if (!event.repeat) choose(options[active]);
    } else {
      if (
        !picker.manual &&
        ["Enter", "ArrowLeft", "ArrowRight", "Home", "End", "Tab"].includes(
          event.key,
        )
      )
        close();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  return {
    close,
    suggest,
    handleKey,
    editorProps:
      picker && !picker.manual
        ? { ...(open && controls), onBlur: close, onPointerDown: close }
        : {},
    button: members && (
      <button
        type="button"
        ref={trigger}
        aria-label="Mention someone"
        title="Mention someone"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        disabled={locked}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          if (picker?.manual) return close();
          rememberSelection();
          setPicker({
            manual: true,
            search: "",
            active: 0,
            replace: picker?.replace,
          });
        }}
      >
        <AtSign size={19} />
      </button>
    ),
    panel: open && (
      <div
        className="composer-members"
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) close();
        }}
      >
        {picker.manual && (
          <div className="composer-member-search">
            <input
              {...controls}
              type="search"
              autoFocus
              aria-label="Search members"
              placeholder="Search members"
              value={picker.search}
              onChange={(event) =>
                setPicker({ ...picker, search: event.target.value, active: 0 })
              }
              onKeyDown={handleKey}
            />
            <button type="button" aria-label="Close mentions" onClick={dismiss}>
              <X size={17} />
            </button>
          </div>
        )}
        <div
          className="composer-member-list"
          role="listbox"
          aria-label="Members"
          id={id}
        >
          {options.map((user, index) => (
            <button
              key={user.id}
              role="option"
              aria-label={user.name}
              aria-description={user.email}
              aria-selected={active === index}
              id={`${id}-${index}`}
              tabIndex={-1}
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(user)}
            >
              <Avatar {...user} size={30} />
              <span>
                <strong>{user.name}</strong>
                <small>{user.email}</small>
              </span>
            </button>
          ))}
        </div>
        {!options.length && <p role="status">No matching members</p>}
      </div>
    ),
  };
}
