import { useCallback, useEffect, useRef, useState } from "react";

/** Apps, automations and agent systems can be created from a chat. Keep
 * the last good list through outages and ignore results overtaken by an edit. */
export function useLibraryItems<T>(load: () => Promise<T[]>, poll = false) {
  const [items, setItems] = useState<T[]>([]);
  const [error, setError] = useState(false);
  const latest = useRef<Promise<T[]> | null>(null);
  const refresh = useCallback(() => {
    const request = load();
    latest.current = request;
    return request.then((rows) => {
      if (latest.current !== request) return;
      setItems(rows);
      setError(false);
    }).catch(() => {
      if (latest.current === request) setError(true);
    }).finally(() => {
      if (latest.current === request) latest.current = null;
    });
  }, [load]);

  useEffect(() => {
    void refresh();
    if (!poll) return;
    const timer = setInterval(() => {
      if (!latest.current) void refresh();
    }, 5000);
    return () => clearInterval(timer);
  }, [refresh, poll]);

  return { items, error, refresh };
}
