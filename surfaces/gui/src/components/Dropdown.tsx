import { useState } from "react";
import { Icon } from "./Icon";

export interface Option {
  value: string;
  label: string;
  description?: string;
  badge?: { text: string; tone?: "free" | "paid" };
}

function Badge({ badge }: Pick<Option, "badge">) {
  if (!badge) return null;
  const tone = badge.tone === "paid" ? "bg-warnSoft text-warnInk"
    : badge.tone === "free" ? "bg-accentSoft text-tealInk" : "bg-paper text-muted";
  return (
    <span className={`dd-badge text-[11.5px] font-medium tabular-nums rounded-md px-1.5 py-0.5 ${tone}`}>
      {badge.text}
    </span>
  );
}

interface Props {
  prefix?: string;
  value: string;
  options: Option[];
  onChange: (value: string) => void;
  align?: "left" | "right";
  // Extra classes appended to the trigger pill (e.g. "chip" for a bordered composer-head chip).
  className?: string;
}

export function Dropdown({ prefix, value, options, onChange, align = "left", className }: Props) {
  const [open, setOpen] = useState(false);
  const current = options.find((o) => o.value === value);
  const label = (prefix ? `${prefix}: ` : "") + (current?.label || value);
  return (
    <div className="dd">
      <button
        className={"pill" + (className ? " " + className : "")}
        onClick={() => setOpen((v) => !v)}
        title={current?.badge ? `${label}, ${current.badge.text}` : label}
        aria-expanded={open}
      >
        <span className="pill-label">{label}</span>
        <Badge badge={current?.badge} />
        <Icon name="chevronDown" size={13} className="caret" />
      </button>
      {open && (
        <>
          <div className="dd-backdrop" onClick={() => setOpen(false)} />
          <div className={"dd-menu " + align + (options.some((o) => o.badge) ? " dd-with-badges" : "")}>
            {options.map((o) => (
              <div
                key={o.value}
                className={"dd-item" + (o.value === value ? " sel" : "")}
                onClick={() => {
                  onChange(o.value);
                  setOpen(false);
                }}
              >
                <div className="dd-label">
                  {o.label}
                  {o.value === value && <span className="chk">✓</span>}
                  <Badge badge={o.badge} />
                </div>
                {o.description && <div className="dd-desc">{o.description}</div>}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
