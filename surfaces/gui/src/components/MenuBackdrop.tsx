import { useEffect, useRef } from "react";

/** Behind an open menu: a click anywhere else closes it, and so does Escape, before the message
 *  box sees the key (there it stops the task). `layer` sits just under the menu's own z-index. */
export function MenuBackdrop({ onClose, layer = "z-30" }: { onClose: () => void; layer?: string }) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      close.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  return <div className={`fixed inset-0 ${layer}`} onClick={onClose} />;
}
