/** The keyboard shortcuts, in one place: the "?" overlay and the transfer guide read the
 *  same list, so what is advertised is what works (owner ask 2026-09-17: most of these
 *  existed, nobody knew). */
import { useEffect } from "react";
import { useT } from "../i18n";

export const SHORTCUTS: { keys: string; what: string }[] = [
  { keys: "/", what: "Commands and skills" },
  { keys: "@", what: "Point at a file" },
  { keys: "⇧⇥", what: "Cycle Default → Accept edits → Plan" },
  { keys: "⏎", what: "Send · ⇧⏎ new line" },
  { keys: "Esc", what: "Stop the current task · close a popup" },
  { keys: "y · a · n", what: "Answer an approval: yes · yes, always · no" },
  { keys: "⌘K", what: "Search conversations" },
  { keys: "⌘B", what: "Hide or show the sidebar" },
  { keys: "⌘,", what: "Settings" },
  { keys: "?", what: "This sheet" },
];

/** The keys of the Mail page (`mail/mailKeys.ts`). The same letters other mail apps use. */
const MAIL_SHORTCUTS: typeof SHORTCUTS = [
  { keys: "j · k", what: "Next conversation · previous one" },
  { keys: "r · a · f", what: "Reply · reply all · forward" },
  { keys: "e · #", what: "Archive · move to bin" },
  { keys: "z", what: "Undo the last archive or bin" },
  { keys: "u", what: "Mark unread" },
  { keys: "c · /", what: "New message · search" },
];

export function ShortcutsSheet({ onClose }: { onClose: () => void }) {
  const t = useT();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-[60] grid place-items-center bg-black/30" onClick={onClose} data-testid="shortcuts-sheet">
      <div
        className="w-[380px] max-w-[92vw] max-h-[92vh] overflow-y-auto rounded-2xl border border-line bg-panel shadow-2xl p-5"
        role="dialog"
        aria-label={t("Keyboard shortcuts")}
        onClick={(e) => e.stopPropagation()}
      >
        {[{ title: "Keyboard shortcuts", rows: SHORTCUTS }, { title: "In Mail", rows: MAIL_SHORTCUTS }].map((part) => (
          <div key={part.title} className="mb-4">
            <div className="text-[15px] font-semibold mb-3">{t(part.title)}</div>
            <div className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-[13px]">
              {part.rows.map((s) => (
                <div key={s.keys} className="contents">
                  <kbd className="justify-self-start self-center px-1.5 py-0.5 rounded-md border border-line bg-paper text-[12px] tabular-nums whitespace-nowrap">
                    {s.keys}
                  </kbd>
                  <span className="text-muted self-center">{t(s.what)}</span>
                </div>
              ))}
            </div>
          </div>
        ))}
        <div className="text-[11.5px] text-faint">{t("Press ? anywhere outside a text box to open this.")}</div>
      </div>
    </div>
  );
}
