import { useState } from "react";

/** Text that turns into a field on click. Enter or clicking elsewhere saves; Escape does not. */
export function EditableText({ value, empty = "", label, className, testId, maxLength, onSave }: {
  value: string; empty?: string; label: string; className: string; testId: string; maxLength: number;
  onSave: (text: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  if (draft === null) return (
    <button className={className} title={value || label} data-testid={testId} onClick={() => setDraft(value)}
      {...(value && { "data-no-translate": true })}>{value || empty}</button>
  );
  return (
    <input
      className="tmpl-input app-title-input"
      autoFocus
      aria-label={label}
      maxLength={maxLength}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Escape") setDraft(null);
        if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur();
      }}
      onBlur={() => {
        setDraft(null);
        if (draft.trim() !== value) onSave(draft.trim());
      }}
    />
  );
}
