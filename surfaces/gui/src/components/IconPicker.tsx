import { useState } from "react";
import { useT } from "../i18n";
import { CHOOSABLE_ICONS, Icon, type IconName } from "./Icon";
import { MenuBackdrop } from "./MenuBackdrop";

/** The icon of a project or an app: click it to choose another. `kind` names the test ids. */
export function IconPicker({ value, onPick, kind, className }: {
  value: IconName; onPick: (icon: IconName) => void; kind: string; className: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className="relative">
      <button className={className} data-testid={`${kind}-emoji`} title={t("Choose an icon")}
        aria-label={t("Choose an icon")} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <Icon name={value} size={20} />
      </button>
      {open && <>
        <MenuBackdrop layer="z-10" onClose={() => setOpen(false)} />
        <div className="absolute z-20 mt-1.5 p-2 rounded-xl2 border border-line bg-panel shadow-xl grid grid-cols-8 gap-1 w-[280px]">
          {CHOOSABLE_ICONS.map((name) => (
            <button
              key={name}
              className="w-8 h-8 rounded-lg hover:bg-paper flex items-center justify-center text-muted hover:text-ink"
              data-testid={`${kind}-icon-${name}`}
              aria-label={name}
              onClick={() => {
                setOpen(false);
                onPick(name);
              }}
            >
              <Icon name={name} size={17} />
            </button>
          ))}
        </div>
      </>}
    </div>
  );
}
