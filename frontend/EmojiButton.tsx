import { lazy, Suspense, useState } from "react";
import { createPortal } from "react-dom";
import { Smile, SmilePlus } from "lucide-react";

const EmojiPicker = lazy(() => import("./EmojiPicker"));

export default function EmojiButton({
  reaction = false,
  disabled,
  onOpen,
  onPick,
}: {
  reaction?: boolean;
  disabled: boolean;
  onOpen?: () => void;
  onPick: (emoji: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const label = reaction ? "Add reaction" : "Insert emoji";
  return (
    <>
      <button
        type="button"
        className="icon-button"
        aria-haspopup="dialog"
        aria-label={label}
        title={label}
        disabled={disabled}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          onOpen?.();
          setOpen(true);
        }}
      >
        {reaction ? <SmilePlus size={17} /> : <Smile size={19} />}
      </button>
      {open &&
        createPortal(
          <Suspense fallback={null}>
            <EmojiPicker
              title={label}
              onClose={() => setOpen(false)}
              onPick={(emoji) => {
                setOpen(false);
                onPick(emoji);
              }}
            />
          </Suspense>,
          document.body,
        )}
    </>
  );
}
