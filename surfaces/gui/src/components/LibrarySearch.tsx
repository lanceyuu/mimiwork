import { useRef } from "react";
import { useT } from "../i18n";
import { Icon } from "./Icon";

export function LibrarySearch({ value, label, onChange }: {
  value: string;
  label: string;
  onChange: (value: string) => void;
}) {
  const t = useT();
  const field = useRef<HTMLInputElement>(null);
  return (
    <div className="library-search">
      <Icon name="search" size={15} />
      <input
        ref={field}
        type="search"
        aria-label={label}
        placeholder={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && value) {
            e.stopPropagation();
            onChange("");
          }
        }}
      />
      {value && (
        <button className="link" onClick={() => { onChange(""); field.current?.focus(); }}>
          {t("Clear search")}
        </button>
      )}
    </div>
  );
}

export function matchesSearch(query: string, ...fields: (string | null | undefined)[]) {
  const text = fields.join(" ").toLocaleLowerCase();
  return query.toLocaleLowerCase().trim().split(/\s+/).every((word) => text.includes(word));
}
