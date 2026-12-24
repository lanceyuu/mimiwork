import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { MailReply } from "../../api";
import { useT } from "../../i18n";
import { Icon } from "../Icon";
import { ALL_ACCOUNTS, MailAccountPicker } from "./MailAccountPicker";
import { MailAsk } from "./MailAsk";
import { MailDraftPane } from "./MailComposer";
import { MailList } from "./MailList";
import { MailReader } from "./MailReader";
import { MailSortingSettings } from "./MailSorting";
import type { MailViewProps } from "./MailView";
import { useMailKeys } from "./mailKeys";
import { MailboxContext } from "./mailbox";
import { MailSentCopy } from "./MailSentCopy";
import { OFFLINE, type OnSent, type SentCopy } from "./mailWork";
import {
  collectMail, searchAccounts, selection, unifiedRows,
  type MailboxSummary, type Selection, type UnifiedTab,
} from "./unifiedMail";

const TABS: Record<UnifiedTab, string> = {
  all: "All mail", attention: "Needs my attention", review: "Ready to review", waiting: "Waiting for others",
};
const ABOUT: Record<UnifiedTab, string> = {
  all: "Inbox and sent conversations across your accounts.",
  attention: "Open questions, mail marked Needs reply and unread mail awaiting sorting.",
  review: "Unsent drafts with a recipient and a message. Review each before sending.",
  waiting: "You wrote last. No newer reply appears in synced mail.",
};
type Action = "new" | "settings" | "ask";
type Notice = {
  text: string; error?: boolean; sent?: { account: string; copy: SentCopy };
  /** The conversation just archived or binned, which can be put back. */
  undo?: { account: string; key: string };
};
type Overview = Awaited<ReturnType<typeof collectMail>>;
type Search = Awaited<ReturnType<typeof searchAccounts>>;
const NOTHING: Overview = { accounts: [], boxes: [], failures: [] };

export function UnifiedMailbox({ onSwitch, onOpenConnectors, onAsk }: MailViewProps & {
  onSwitch: (account: string) => void;
}) {
  const t = useT();
  const [overview, setOverview] = useState<Overview | null>(null);
  const [offline, setOffline] = useState(false);
  const [tab, setTab] = useState<UnifiedTab>("all");
  const [selected, setSelected] = useState<Selection | null>(null);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Search | null>(null);
  const [searching, setSearching] = useState(false);
  const [choose, setChoose] = useState<Action | null>(null);
  const [panel, setPanel] = useState<{ account: string; kind: "ask" | "settings" } | null>(null);
  const [creating, setCreating] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const previous = useRef<MailboxSummary[]>([]);
  const lastPoll = useRef(0);
  const lastSearch = useRef(0);
  const lastAction = useRef(0);
  const changing = useRef(new Set<string>());
  const searchBox = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async (force = false) => {
    const run = ++lastPoll.current;
    const next = await collectMail(previous.current, force).catch(() => null);
    if (run !== lastPoll.current) return;
    setOffline(!next);
    if (!next) return;
    if (next.accounts.length < 2) {
      onSwitch(next.accounts[0] ?? "");
      return;
    }
    previous.current = next.boxes;
    setOverview(next);
    // A disconnected account must not leave a review dialog, draft or search
    // result available to another mailbox, even when the thread IDs agree.
    setSelected((s) => s && !next.accounts.includes(s.account) ? null : s);
    setPanel((p) => p && !next.accounts.includes(p.account) ? null : p);
    setNotice((n) => n?.sent && !next.accounts.includes(n.sent.account) ? null : n);
  }, [onSwitch]);
  const reload = useCallback(() => void refresh(true), [refresh]);

  useEffect(() => {
    let alive = true;
    let timer: number;
    const poll = async () => {
      await refresh();
      if (alive) timer = window.setTimeout(poll, 2000);
    };
    void poll();
    return () => {
      alive = false;
      window.clearTimeout(timer);
      lastPoll.current += 1;
    };
  }, [refresh]);

  const { accounts, boxes, failures } = overview ?? NOTHING;
  const lists = unifiedRows(boxes, t("To"));
  const rows = results ? results.rows.filter((r) => accounts.includes(r.account)) : lists[tab];
  const box = boxes.find((b) => b.account === selected?.account);
  const panelBox = boxes.find((b) => b.account === panel?.account);
  const opened = selected?.opened;
  const syncing = boxes.some((b) => b.status.syncing);

  const reset = () => {
    lastSearch.current++;
    lastAction.current++;
    setResults(null);
    setQuery("");
    setSearching(false);
    setSelected(null);
    setChoose(null);
    setPanel(null);
    setNotice(null);
  };
  const search = async (event: FormEvent) => {
    event.preventDefault();
    if (!query.trim()) return reset();
    const run = ++lastSearch.current;
    lastAction.current++;
    setSearching(true);
    setNotice(null);
    setSelected(null);
    setPanel(null);
    setChoose(null);
    const next = await searchAccounts(boxes, query.trim());
    if (run !== lastSearch.current) return;
    setResults(next);
    setSearching(false);
  };
  const sync = async () => {
    const failed = await Promise.all(boxes.map(async (b) => {
      const result = await b.client.syncMail().catch(() => null);
      return result?.ok ? "" : b.account;
    }));
    if (failed.some(Boolean)) setNotice({ text: t("Could not sync") + " " + failed.filter(Boolean).join(", "), error: true });
    reload();
  };
  const act = async (action: Action, target: MailboxSummary) => {
    setChoose(null);
    const { account, client } = target;
    if (action !== "new") return setPanel({ kind: action, account });
    const run = ++lastAction.current;
    setCreating(true);
    const reply = await client.createMailDraft().catch(() => null);
    setCreating(false);
    if (run !== lastAction.current) return;
    if (!reply?.ok || !reply.draft) return setNotice({ text: t(reply?.error || OFFLINE), error: true });
    reset();
    setTab("review");
    setSelected(selection(account, { kind: "draft", id: reply.draft.id }));
  };
  const targetAccount = (action: Action) => {
    setPanel(null);
    setChoose(null);
    if (panel?.kind === action || choose === action) return;
    if (action !== "new" && box) return void act(action, box);
    setChoose(action);
  };
  const closeReader = () => {
    setSelected((s) => s?.id === selected?.id ? null : s);
    reload();
  };
  const openRow = (row: Selection | undefined) => {
    lastAction.current++;
    setSelected(row ?? null);
    setNotice(null);
    setPanel(null);
    setChoose(null);
  };
  // Whether a conversation was opened with a click or a key, the next one is beside it.
  const beside = (by: number): Selection | undefined => {
    const at = rows.findIndex((r) => r.id === selected?.id);
    return rows[at < 0 ? 0 : at + by];
  };
  const step = (by: number) => {
    const next = beside(by);
    if (next) openRow(next);
  };
  // `gone` says what became of a conversation that leaves the inbox. The next one then
  // opens, unless something else was opened while the server was answering. The conversation
  // stays open until then, so a second press of the key is not sent.
  const change = async (request: () => Promise<MailReply & { undo?: boolean }>, gone = "") => {
    const from = selected;
    const id = from?.id ?? "";
    if (changing.current.has(id)) return;
    changing.current.add(id);
    const next = gone ? beside(1) ?? beside(-1) : undefined;
    const result = await request().catch(() => null);
    changing.current.delete(id);
    if (!result?.ok) return setNotice({ text: t(result?.error || OFFLINE), error: true });
    setSelected((now) => (now?.id === from?.id ? next ?? null : now));
    if (gone && from?.opened.kind === "thread") {
      const { key } = from.opened;
      setResults((now) => now && {
        ...now, rows: now.rows.filter((r) => r.account !== from.account || r.opened.kind !== "thread" || r.opened.key !== key),
      });
      setNotice({ text: t(gone), undo: result.undo ? { account: from.account, key } : undefined });
    }
    reload();
  };
  const undo = async ({ account, key }: { account: string; key: string }) => {
    setNotice(null);
    const result = await boxes.find((b) => b.account === account)?.client.undoMailMove(key).catch(() => null);
    setNotice(result?.ok ? { text: t("Moved back to the inbox.") } : { text: t(result?.error || OFFLINE), error: true });
    if (result?.ok) setSelected(selection(account, { kind: "thread", key }));
    reload();
  };
  const sent: OnSent = (note, copy) => {
    if (box && copy) {
      closeReader();
      setNotice({ text: t(note || "Sent."), sent: { account: box.account, copy } });
    } else {
      reload();
      setNotice((current) => current?.sent ? current : { text: [box?.account, t(note || "Sent.")].filter(Boolean).join(", ") });
    }
  };
  const sendFailed = (reason: string) => {
    setNotice({ text: `${box?.account} — ${t("Your message was not sent.")} ${t(reason)}`, error: true });
    reload();
  };
  useMailKeys({
    j: () => step(1),
    k: () => step(-1),
    ArrowDown: () => step(1),
    ArrowUp: () => step(-1),
    c: !creating && (() => targetAccount("new")),
    "/": () => searchBox.current?.focus(),
    z: !!notice?.undo && (() => void undo(notice.undo!)),
  });

  if (!overview) return (
    <main className="app-page mail-page" data-testid="mail-page">
      {offline ? <div className="mail-error" role="alert">
        {t(OFFLINE)} <button className="link" onClick={reload}>{t("Retry")}</button>
      </div> : <div className="mail-note" role="status">{t("Loading…")}</div>}
    </main>
  );

  return (
    <main className="app-page mail-page" data-testid="mail-page">
      <div className="app-head">
        <div className="app-head-text">
          <span className="app-title">{t("Mail")}</span>
          <span className="app-desc">
            <MailAccountPicker accounts={accounts} account={ALL_ACCOUNTS} onSwitch={onSwitch} onManage={onOpenConnectors} />
            {syncing && " " + t("Syncing…")}
          </span>
        </div>
        <form className="mail-search" role="search" onSubmit={search}>
          <input ref={searchBox} type="search" className="tmpl-input" data-testid="mail-search" value={query}
            aria-label={t("Search mail")} placeholder={t("Search all accounts")}
            onChange={(e) => {
              setQuery(e.target.value);
              if (!e.target.value && (searching || results)) reset();
            }} />
        </form>
        <div className="app-head-actions">
          {onAsk && <button className="btn sm" data-testid="mail-ask" onClick={() => targetAccount("ask")}>
            <Icon name="logo" size={14} /> {t("Ask Mimi")}
          </button>}
          <button className="btn sm" data-testid="mail-new" disabled={creating} onClick={() => targetAccount("new")}>
            <Icon name="pencil" size={14} /> {t("New message")}
          </button>
          <button className="btn sm" data-testid="mail-sorting" onClick={() => targetAccount("settings")}>{t("Settings")}</button>
          <button className="btn sm" data-testid="mail-refresh" disabled={syncing} onClick={() => void sync()}>
            <Icon name="refresh" size={14} /> {t("Refresh")}
          </button>
        </div>
      </div>
      {(offline || failures.length > 0) && (
        <div className="mail-error mail-banner" role="alert">
          {offline ? t(OFFLINE) : t("Mail may be out of date for") + " " + failures.join(", ")}{" "}
          <button className="mail-inline-link" onClick={reload}>{t("Retry")}</button>
        </div>
      )}
      <div className="mail-body">
        <div className="mail-list-pane">
          {results || searching ? (
            <div className="mail-search-head">
              <span>{t("Search results")}</span>
              <button className="mail-inline-link" data-testid="mail-search-clear" onClick={reset}>{t("Back to inbox")}</button>
            </div>
          ) : (
            <>
              <div className="mail-tabs mail-unified-tabs">
                {(Object.keys(TABS) as UnifiedTab[]).map((name) => (
                  <button key={name} data-testid={`mail-tab-${name}`} aria-pressed={tab === name}
                    className={"mail-tab" + (tab === name ? " active" : "")}
                    onClick={() => { reset(); setTab(name); }}>
                    {t(TABS[name])}
                    {name !== "all" && lists[name].length > 0 && <span className="mail-tab-count">{lists[name].length}</span>}
                  </button>
                ))}
              </div>
              <div className="mail-unified-hint">{t(ABOUT[tab])}</div>
            </>
          )}
          {!!results?.failures.length && (
            <div className="mail-error" role="alert">{t("Could not search")} {results.failures.join(", ")}</div>
          )}
          <MailList rows={searching ? [] : rows} selected={selected?.id ?? ""}
            empty={t(searching ? "Searching…" : results ? "Nothing found." : "No mail here yet.")}
            onOpen={(id) => openRow(rows.find((r) => r.id === id))} />
        </div>
        <div className="mail-reader-pane">
          {choose && (
            <section className="mail-settings" data-testid="mail-choose-account">
              <div className="mail-settings-head">
                <strong>{t(choose === "new" ? "Send from" : "Choose an email account")}</strong>
                <button className="mail-inline-link" onClick={() => setChoose(null)}>{t("Cancel")}</button>
              </div>
              <div className="flex flex-wrap gap-2">
                {boxes.map((b) => <button key={b.account} className="btn sm" onClick={() => void act(choose, b)}>{b.account}</button>)}
              </div>
            </section>
          )}
          {panel && panelBox && <MailboxContext.Provider key={panelBox.account} value={panelBox}>
            {!box && <div className="mail-selected-account">{panelBox.account}</div>}
            {panel.kind === "settings"
              ? <MailSortingSettings onChanged={reload} onClose={() => setPanel(null)} />
              : onAsk && <MailAsk about={opened && opened.kind !== "draft" ? opened : null}
                onAsk={onAsk} onClose={() => setPanel(null)} />}
          </MailboxContext.Provider>}
          {notice?.sent ? <MailSentCopy copy={notice.sent.copy} from={notice.sent.account}
            note={notice.text} onClose={() => setNotice(null)} /> :
            notice && <div className={notice.error ? "mail-error mail-notice" : "mail-note mail-notice"}
            role={notice.error ? "alert" : "status"} data-testid="mail-notice">
              {notice.text}
              {notice.undo && <button className="mail-inline-link" data-testid="mail-undo" title={`${t("Undo")} (Z)`}
                onClick={() => void undo(notice.undo!)}>{t("Undo")}</button>}
            </div>}
          {box && selected && opened ? (
            <MailboxContext.Provider key={selected.id} value={box}>
              <div className="mail-selected-account" data-testid="mail-open-account" data-no-translate>{box.account}</div>
              {opened.kind === "draft"
                ? <MailDraftPane id={opened.id} asked={opened.asked} onSent={sent} onSendFailed={sendFailed} onClosed={closeReader} />
                : <MailReader opened={opened} canArchive={box.status.can_archive} canBin={box.status.can_bin}
                    onArchive={(key) => void change(() => box.client.archiveMailThread(key), "Archived.")}
                    onBin={(key) => void change(() => box.client.binMailThread(key), "Moved to the bin.")}
                    onUnread={(key) => void change(() => box.client.markMailThread(key, false))}
                    onStarted={(id) => setSelected(selection(box.account, { kind: "draft", id, asked: true }))}
                    onChanged={reload} onDrafts={reload} onSent={sent} onSendFailed={sendFailed} />}
            </MailboxContext.Provider>
          ) : !choose && !panel && !notice && <div className="mail-placeholder">{t("Select a conversation to read it.")}</div>}
        </div>
      </div>
    </main>
  );
}
