import { useEffect, useRef } from "react";

/** Single keys for the Mail page, the ones other mail apps use. They work outside a text
 *  box and with no dialog open. The arrows move only while the list has the focus, and
 *  scroll as usual everywhere else.
 *
 *  After a click inside an email the focus is in its frame, where nothing may run, so the
 *  keys wait until the user clicks back outside it. */
export function useMailKeys(keys: Record<string, (() => unknown) | undefined | false>) {
  const latest = useRef(keys);
  latest.current = keys;
  useEffect(() => {
    const press = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return;
      const at = event.target instanceof Element ? event.target : null;
      if (at?.closest("input, textarea, select, [contenteditable]")) return;
      if (event.key.startsWith("Arrow") && !at?.closest(".mail-list")) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      const act = latest.current[event.key];
      if (!act) return;
      event.preventDefault();
      act();
    };
    window.addEventListener("keydown", press);
    return () => window.removeEventListener("keydown", press);
  }, []);
}
