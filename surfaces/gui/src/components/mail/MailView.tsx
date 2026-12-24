import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { MailboxContext, useMailbox } from "./mailbox";
import * as api from "../../api";
import {
  type MailDraft,
  type MailEnvelope,
  type MailReply,
  type MailStatus,
  type MailThreadRow,
} from "../../api";
import { useT } from "../../i18n";
import type { Attachment } from "../../types";
import { Icon } from "../Icon";
import { ALL_ACCOUNTS, MailAccountPicker } from "./MailAccountPicker";
import { UnifiedMailbox } from "./UnifiedMailbox";
import { ConnectMailbox } from "./ConnectMailbox";
import { MailAsk } from "./MailAsk";
import { MailDraftPane } from "./MailComposer";
import { formatMailDate, MailList, type MailRow } from "./MailList";
import { MailSentCopy } from "./MailSentCopy";
import { useMailKeys } from "./mailKeys";
import { fileNames, isUntouched, type SentCopy } from "./mailWork";
import { MailReader, type Opened } from "./MailReader";
import { MailSortingOffer, MailSortingSettings } from "./MailSorting";

const POLL_MS = 2000;
const SYNC_EVERY_MS = 120_000;
const OFFLINE = "Could not reach MimiWork. Try again.";

type Tab = "all" | "needs_reply" | "fyi" | "newsletters" | "sent" | "drafts" | "bin";
const SORTED: Tab[] = ["needs_reply", "fyi", "newsletters"];
const TAB_NAMES: Record<Tab, string> = {
  all: "All",
  needs_reply: "Needs reply",
  fyi: "FYI",
  newsletters: "Newsletters",
  sent: "Sent",
  drafts: "Drafts",
  bin: "Bin",
};
const draftRow = (id: string) => `draft/${id}`;
const openedId = (opened: Opened | null): string =>
  !opened
    ? ""
    : opened.kind === "thread"
      ? opened.row ?? opened.key
      : opened.kind === "draft"
        ? draftRow(opened.id)
        : `${opened.folder}/${opened.uid}`;

export interface MailViewProps {
  onOpenConnectors: () => void;
  /** Open a new chat with this question, and the open conversation when there is one. */
  onAsk?: (text: string, attachments?: Attachment[]) => void;
}

export function MailView(props: MailViewProps) {
  const [account, setAccount] = useState("");
  const switchAccount = useCallback((next: string) => {
    // A status response from an unmounted mailbox cannot switch us back.
    setAccount((current) => current === account ? next : current);
  }, [account]);
  const mailbox = useMemo(() => ({
    account, client: account && account !== ALL_ACCOUNTS ? api.mailFor(account) : api,
  }), [account]);
  if (account === ALL_ACCOUNTS) return <UnifiedMailbox {...props} onSwitch={switchAccount} />;
  // The key drops the previous mailbox's reader, search and review dialog in
  // one render. Unmount flushes pending edits through the old client.
  return (
    <MailboxContext.Provider value={mailbox}>
      <Mailbox key={account} {...props} onSwitch={switchAccount} />
    </MailboxContext.Provider>
  );
}

function Mailbox({ onOpenConnectors, onAsk, onSwitch }: MailViewProps & { onSwitch: (address: string) => void }) {
  const { account, client: {
    archiveMailThread, binMailThread, createMailDraft, getMailBin, getMailDrafts, getMailStatus,
    getMailThreads, markMailThread, putMailSettings, restoreMailMessage, searchMail, syncMail, undoMailMove,
  } } = useMailbox();
  const t = useT();
  const [status, setStatus] = useState<MailStatus | null>(null);
  const [offline, setOffline] = useState(false);
  const [creating, setCreating] = useState(false);
  const [threads, setThreads] = useState<MailThreadRow[]>([]);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<MailEnvelope[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [picked, setTab] = useState<Tab>("all");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [askOpen, setAskOpen] = useState(false);
  const [drafts, setDrafts] = useState<MailDraft[]>([]);
  // What was sent; null until its tab has been opened and the list has come back.
  const [sentRows, setSentRows] = useState<MailThreadRow[] | null>(null);
  // What is in the bin; null until its tab has been opened and the list has come back.
  const [binRows, setBinRows] = useState<MailEnvelope[] | null>(null);
  // One line above the reader: that a message went, or why something could not be done
  // when the place that would have said so is no longer on screen. `undo` is the
  // conversation just archived or binned, once the server has said it can come back.
  const [notice, setNotice] = useState<{ text: string; bad: boolean; copy?: SentCopy; undo?: string } | null>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const draftsRun = useRef(0);
  const revision = useRef(-1);
  const lastSync = useRef(0);
  const searchRun = useRef(0);

  const refresh = useCallback(async (force = false): Promise<MailStatus | null> => {
    const next = await getMailStatus().catch(() => null);
    setOffline(!next);
    if (!next) return null;
    if (next.account_id !== undefined && next.account_id !== account) {
      onSwitch(next.account_id);
      return null;
    }
    setStatus(next);
    if (next.connected && (force || next.revision !== revision.current)) {
      const rows = await getMailThreads().catch(() => null);
      // A list that failed to load is asked for again on the next tick.
      revision.current = rows ? next.revision : -1;
      if (rows) setThreads(rows);
    }
    return next;
  }, [getMailStatus, getMailThreads, account, onSwitch]);

  const startSync = useCallback(() => {
    lastSync.current = Date.now();
    void syncMail()
      .then(() => refresh())
      .catch(() => undefined);
  }, [refresh, syncMail]);

  useEffect(() => {
    let alive = true;
    void refresh(true).then((now) => {
      if (alive && now?.connected) startSync();
    });
    // ponytail: asks for status every two seconds for as long as Mail is open, and syncs
    // every two minutes. Move to a pushed event if the polling is ever seen to cost anything.
    const timer = window.setInterval(() => {
      void refresh().then((now) => {
        const due = Date.now() - lastSync.current > SYNC_EVERY_MS;
        if (alive && now?.connected && !now.syncing && due) startSync();
      });
    }, POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [refresh, startSync]);

  const reload = useCallback(() => void refresh(true), [refresh]);

  const loadDrafts = useCallback(() => {
    const run = (draftsRun.current += 1);
    void getMailDrafts()
      // An answer overtaken by a later request is dropped, or a draft just discarded
      // would come back into the list.
      .then((rows) => run === draftsRun.current && setDrafts(rows))
      .catch(() => undefined);
  }, [getMailDrafts]);
  useEffect(() => {
    if (status?.connected) loadDrafts();
  }, [status?.connected, loadDrafts]);
  // While the Drafts tab is open its rows follow what is being typed in the editor.
  // ponytail: asked for again every two seconds. Have the editor say when it has saved
  // if this is ever seen to cost anything.
  useEffect(() => {
    if (picked !== "drafts") return;
    const timer = window.setInterval(loadDrafts, POLL_MS);
    return () => window.clearInterval(timer);
  }, [picked, loadDrafts]);

  // What was sent is asked for while its tab is open, and again whenever the mailbox
  // changes: a message just sent turns up there once the next sync has read it.
  const hasSent = status?.connected ? status.has_sent : false;
  const mailRevision = status?.revision;
  useEffect(() => {
    if (picked !== "sent" || hasSent === false) return;
    let alive = true;
    void getMailThreads("sent")
      .then((rows) => alive && setSentRows(rows))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [picked, hasSent, mailRevision, getMailThreads]);

  // The bin is asked for the same way: what is moved there turns up after the next sync.
  useEffect(() => {
    if (picked !== "bin") return;
    let alive = true;
    void getMailBin()
      .then((rows) => alive && setBinRows(rows))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [picked, mailRevision, getMailBin]);

  // A reader left during a send reports status only. Keep the new reader open.
  const sent = useCallback(
    (note: string, copy?: SentCopy) => {
      if (copy) setOpened(null);
      setNotice((current) => !copy && current?.copy ? current : { text: t(note || "Sent."), bad: false, copy });
      loadDrafts();
      reload();
    },
    [loadDrafts, reload, t],
  );
  // Only reached when the reader that was sending has been left: say it here, and say
  // where the message is, because nothing else on screen will.
  const sendFailed = useCallback(
    (reason: string) => {
      setNotice({ text: `${t("Your message was not sent.")} ${t(reason)} ${t("It is under Drafts.")}`, bad: true });
      loadDrafts();
    },
    [loadDrafts, t],
  );

  const newMessage = async () => {
    if (creating) return;
    setCreating(true);
    const reply = await createMailDraft().catch(() => null);
    setCreating(false);
    if (!reply?.ok || !reply.draft) return setNotice({ text: t(reply?.error || OFFLINE), bad: true });
    clearSearch();
    setNotice(null);
    setTab("drafts");
    setOpened({ kind: "draft", id: reply.draft.id });
    loadDrafts();
  };

  // The list changes first so it answers at once. If the server refuses, the reload
  // brings the row back and it carries the reason. `gone` says what became of a
  // conversation that leaves the inbox; the next one then opens, so that a full inbox can
  // be worked through without going back to the list each time.
  const change = async (key: string, call: () => Promise<MailReply & { undo?: boolean }>, gone = "") => {
    const at = gone ? rows.findIndex((row) => row.id === openedId(opened)) : -1;
    const next = at < 0 ? undefined : rows[at + 1] ?? rows[at - 1];
    if (next) open(next.id);
    else setOpened(null);
    setNotice(gone ? { text: t(gone), bad: false } : null);
    if (gone) {
      setThreads((now) => now.filter((row) => row.key !== key));
      setResults((now) => now && now.filter((row) => row.thread_key !== key));
    }
    const reply = await call().catch((): MailReply & { undo?: boolean } => ({ ok: false, error: OFFLINE }));
    if (gone) setNotice(reply.ok ? { text: t(gone), bad: false, undo: reply.undo ? key : undefined } : null);
    setRowErrors((errors) => {
      const next = { ...errors };
      if (reply.ok) delete next[key];
      else next[key] = t(reply.error || OFFLINE);
      return next;
    });
    // If this reload cannot reach the sidecar either, the next tick must still fetch the
    // list, or a row taken out a moment ago would stay missing.
    revision.current = -1;
    await refresh(true);
  };

  const undo = async (key: string) => {
    setNotice(null);
    const reply = await undoMailMove(key).catch((): MailReply => ({ ok: false, error: OFFLINE }));
    setNotice({ text: t(reply.ok ? "Moved back to the inbox." : reply.error || OFFLINE), bad: !reply.ok });
    if (reply.ok) setOpened({ kind: "thread", key });
    revision.current = -1;
    await refresh(true);
  };

  // The row leaves the bin's list at once. If the server refuses, the reason is said
  // above the reader and the list is asked for again, which brings the row back.
  const restore = async (folder: string, uid: number) => {
    setOpened(null);
    setBinRows((rows) => rows && rows.filter((row) => !(row.folder === folder && row.uid === uid)));
    const reply = await restoreMailMessage(folder, uid).catch((): MailReply => ({ ok: false, error: OFFLINE }));
    setNotice({ text: t(reply.ok ? "Moved back to the inbox." : reply.error || OFFLINE), bad: !reply.ok });
    if (!reply.ok) void getMailBin().then(setBinRows).catch(() => undefined);
    revision.current = -1;
    await refresh(true);
  };

  const clearSearch = () => {
    searchRun.current += 1;
    setSearching(false);
    setQuery("");
    setResults(null);
    setSearchError("");
    setNotice(null);
    setOpened(null);
  };

  const search = async (event: FormEvent) => {
    event.preventDefault();
    const words = query.trim();
    if (!words) return clearSearch();
    const run = (searchRun.current += 1);
    setSearching(true);
    setSearchError("");
    setNotice(null);
    setOpened(null);
    const reply = await searchMail(words).catch(() => ({ ok: false, error: OFFLINE, results: [] }));
    // An answer to a search that has since been replaced, or left, is dropped.
    if (run !== searchRun.current) return;
    setSearching(false);
    setResults(reply.ok ? (reply.results ?? []) : []);
    if (!reply.ok) setSearchError(t(reply.error || OFFLINE));
  };

  // The sorted tabs exist only while sorting is on. If it is turned off while one of them
  // is showing, the list falls back to the whole inbox.
  const tabs: Tab[] = status?.sorting ? ["all", ...SORTED, "sent", "drafts", "bin"] : ["all", "sent", "drafts", "bin"];
  const tab: Tab = tabs.includes(picked) ? picked : "all";

  // A search result and a message in the bin are each one message, shown by itself.
  const single = results ?? (tab === "bin" ? (binRows ?? []) : null);
  // A message started and left untouched is not worth a row. New message, or opening its
  // conversation again, brings it back.
  const kept = drafts.filter((d) => !isUntouched(d) || draftRow(d.id) === openedId(opened));
  const rows: MailRow[] = single
    ? single.map((r) => ({
        id: `${r.folder}/${r.uid}`,
        sender: r.from,
        subject: r.subject,
        date: r.date,
        // Nothing in the bin is waiting to be read.
        unread: results ? r.unread : false,
        has_attachments: r.has_attachments,
        folder: results ? r.folder_name || r.folder : undefined,
      }))
    : tab === "drafts"
      ? kept.map((d) => ({
          id: draftRow(d.id),
          sender: d.to || t("No recipient yet"),
          draftFile: fileNames(d).join(", "),
          draftQuestion: d.question?.prompt,
          subject: d.subject,
          date: d.updated_at,
          unread: false,
        }))
      : tab === "sent"
        ? // Shown by who it went to: every one of these is from the user.
          (status?.has_sent === false ? [] : (sentRows ?? [])).map((row) => ({ ...row, id: row.key, sender: `${t("To")}: ${row.to || "—"}` }))
        : threads
            .filter((row) => tab === "all" || row.category === tab)
            .map((row) => ({ ...row, id: row.key, error: rowErrors[row.key] }));

  const open = (id: string) => {
    setNotice(null);
    const draft = single ? undefined : drafts.find((d) => draftRow(d.id) === id);
    if (draft) {
      // A reply is shown with the conversation it answers while that is still in the
      // inbox; otherwise, and for a new message, the draft is shown by itself.
      const inInbox = draft.thread_key && threads.some((row) => row.key === draft.thread_key);
      return setOpened(inInbox ? { kind: "thread", key: draft.thread_key, row: id } : { kind: "draft", id: draft.id });
    }
    // Opening a row is the user having seen why its last change failed.
    setRowErrors((errors) => {
      if (!(id in errors)) return errors;
      const next = { ...errors };
      delete next[id];
      return next;
    });
    const result = single?.find((r) => `${r.folder}/${r.uid}` === id);
    setOpened(
      !result
        ? { kind: "thread", key: id }
        : results && result.thread_key
          ? // Still in the inbox: opened as the conversation, with all that can be done to it.
            { kind: "thread", key: result.thread_key, row: id }
          : { kind: "message", folder: result.folder, uid: result.uid },
    );
  };

  // Whether a conversation was opened with a click or a key, the next one is beside it.
  const step = (by: number) => {
    const at = rows.findIndex((row) => row.id === openedId(opened));
    const next = rows[at < 0 ? 0 : at + by];
    if (next) open(next.id);
  };
  useMailKeys({
    j: () => step(1),
    k: () => step(-1),
    ArrowDown: () => step(1),
    ArrowUp: () => step(-1),
    c: () => void newMessage(),
    "/": () => searchBox.current?.focus(),
    z: !!notice?.undo && (() => void undo(notice.undo!)),
  });

  if (!status) return (
    <main className="app-page mail-page p-4" data-testid="mail-page">
      {offline ? (
        <div className="mail-error" role="alert">
          {t(OFFLINE)} <button className="link" onClick={reload}>{t("Retry")}</button>
        </div>
      ) : <div role="status" className="mail-note">{t("Loading…")}</div>}
    </main>
  );

  const answerOffer = async (on: boolean) => {
    const reply = await putMailSettings({ sorting: on }).catch(() => null);
    if (!reply?.ok) setNotice({ text: t(reply?.error || OFFLINE), bad: true });
    await refresh(true);
    if (reply?.ok && on) startSync();
  };

  const connected = () => void refresh(true).then((now) => now?.connected && startSync());
  if (!status.connected) {
    return (
      <main className="app-page mail-page" data-testid="mail-page">
        <div className="mail-welcome" data-testid="mail-not-connected">
          <h2>{t("Mail")}</h2>
          <p>{t("Read, answer and sort your email here. Gmail, iCloud, Fastmail, Yahoo, GMX, QQ, 163 and any other mailbox with an app password can be connected.")}</p>
          <p>{t("For a personal Gmail inbox here, use an app password. The separate Gmail connector lets agents work with your email.")}</p>
          <ConnectMailbox label="Connect your mailbox" className="btn-primary" onConnected={connected} onOpenConnectors={onOpenConnectors} />
        </div>
      </main>
    );
  }

  const syncLine = status.syncing
    ? t("Syncing…")
    : status.last_sync
      ? `${t("Last synced")} ${formatMailDate(status.last_sync)}`
      : "";
  const empty = searching
    ? t("Searching…")
    : results
      ? t("Nothing found.")
      : tab === "drafts"
        ? t("No drafts.")
        : tab === "bin"
          ? !binRows
            ? t("Loading…")
            : // Said outright once a sync has looked: an empty list would read as "nothing deleted".
              t(status.has_bin || !status.last_sync ? "The bin is empty." : "Mail could not find a bin folder in this mailbox.")
        : tab !== "sent"
          ? t("No mail here yet.")
          : status.has_sent === false
            ? // Said outright: an empty list would read as "you have sent nothing".
              t("Mail could not find a Sent folder in this mailbox.")
            : !sentRows || (status.has_sent == null && status.syncing)
              ? t("Loading…")
              : // Not looked for yet and no sync under way: the banner above says why.
                t(status.has_sent ? "Nothing sent yet." : "No mail here yet.");

  return (
    <main className="app-page mail-page" data-testid="mail-page">
      <div className="app-head">
        <div className="app-head-text">
          <span className="app-title">{t("Mail")}</span>
          <span className="app-desc" data-testid="mail-sync-line" title={offline ? t(OFFLINE) : syncLine}>
            {status.accounts?.length ? (
              <MailAccountPicker accounts={status.accounts} account={account} onSwitch={onSwitch} onManage={onOpenConnectors} />
            ) : status.address}
            {offline || syncLine ? `, ${offline ? t(OFFLINE) : syncLine}` : ""}
          </span>
        </div>
        <form className="mail-search" role="search" onSubmit={search}>
          <input
            ref={searchBox}
            className="tmpl-input"
            type="search"
            data-testid="mail-search"
            placeholder={t("Search mail")}
            aria-label={t("Search mail")}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              if (!event.target.value && (results || searching)) clearSearch();
            }}
          />
        </form>
        <div className="app-head-actions">
          {onAsk && (
            <button className="btn sm" data-testid="mail-ask" aria-expanded={askOpen} onClick={() => setAskOpen((now) => !now)}>
              <Icon name="logo" size={14} /> {t("Ask Mimi")}
            </button>
          )}
          <button className="btn sm" data-testid="mail-new" disabled={creating} onClick={() => void newMessage()}>
            <Icon name="pencil" size={14} /> {t("New message")}
          </button>
          <button className="btn sm" data-testid="mail-sorting" aria-expanded={settingsOpen} onClick={() => setSettingsOpen((now) => !now)}>
            {t("Settings")}
          </button>
          <button className="btn sm" data-testid="mail-refresh" disabled={status.syncing} onClick={startSync}>
            <Icon name="refresh" size={14} /> {t("Refresh")}
          </button>
        </div>
      </div>
      {status.last_error && (
        <div className="mail-error mail-banner" role="alert" data-testid="mail-error">
          {status.last_error}{" "}
          <ConnectMailbox label="Sign in again" className="mail-inline-link" onConnected={connected} onOpenConnectors={onOpenConnectors} />
        </div>
      )}
      <div className="mail-body">
        <div className="mail-list-pane">
          {results ? (
            <div className="mail-search-head">
              <span>{t("Search results")}</span>
              <button className="mail-inline-link" data-testid="mail-search-clear" onClick={clearSearch}>
                {t("Back to inbox")}
              </button>
            </div>
          ) : (
            <div className="mail-tabs">
              {tabs.map((name) => (
                <button
                  key={name}
                  aria-pressed={tab === name}
                  className={"mail-tab" + (tab === name ? " active" : "")}
                  data-testid={`mail-tab-${name}`}
                  onClick={() => {
                    setNotice(null);
                    setTab(name);
                    setOpened(null);
                    if (name === "drafts") loadDrafts();
                  }}
                >
                  {t(TAB_NAMES[name])}
                  {name === "drafts" && kept.length > 0 ? <span className="mail-tab-count">{kept.length}</span> : null}
                </button>
              ))}
            </div>
          )}
          {!results && !status.sorting_asked && <MailSortingOffer onAnswer={(on) => void answerOffer(on)} />}
          {/* A search that failed shows why in place of results, not "Nothing found." */}
          {searchError ? (
            <div className="mail-error" role="alert" data-testid="mail-search-error">{searchError}</div>
          ) : (
            <MailList rows={searching ? [] : rows} selected={openedId(opened)} onOpen={open} empty={empty} />
          )}
        </div>
        <div className="mail-reader-pane">
          {askOpen && onAsk && (
            <MailAsk
              about={opened && opened.kind !== "draft" ? opened : null}
              onAsk={onAsk}
              onClose={() => setAskOpen(false)}
            />
          )}
          {settingsOpen && (
            // Opened afresh when sorting changes elsewhere (the offer above the list), so
            // its switch never shows a state that is no longer true.
            <MailSortingSettings
              key={String(status.sorting)}
              onChanged={() => void refresh(true)}
              onClose={() => setSettingsOpen(false)}
            />
          )}
          {notice?.copy ? (
            <MailSentCopy copy={notice.copy} from={status.address || account}
              note={notice.text} onClose={() => setNotice(null)} />
          ) : notice && (
            <div
              className={notice.bad ? "mail-error mail-notice" : "mail-note mail-notice"}
              role={notice.bad ? "alert" : "status"}
              data-testid="mail-notice"
            >
              {notice.text}
              {notice.undo && (
                <button className="mail-inline-link" data-testid="mail-undo" title={`${t("Undo")} (Z)`} onClick={() => void undo(notice.undo!)}>
                  {t("Undo")}
                </button>
              )}
            </div>
          )}
          {opened?.kind === "draft" ? (
            <MailDraftPane
              key={openedId(opened)}
              id={opened.id}
              asked={opened.asked}
              onSent={sent}
              onSendFailed={sendFailed}
              onClosed={() => {
                setOpened(null);
                loadDrafts();
              }}
            />
          ) : opened ? (
            <MailReader
              key={openedId(opened)}
              opened={opened}
              canArchive={status.can_archive}
              canBin={status.can_bin}
              onRestore={
                !results && tab === "bin" && opened.kind === "message" && status.can_bin
                  ? () => void restore(opened.folder, opened.uid)
                  : undefined
              }
              onArchive={(key) => void change(key, () => archiveMailThread(key), "Archived.")}
              onBin={(key) => void change(key, () => binMailThread(key), "Moved to the bin.")}
              onUnread={(key) => void change(key, () => markMailThread(key, false))}
              onChanged={reload}
              onDrafts={loadDrafts}
              onStarted={(id) => setOpened({ kind: "draft", id, asked: true })}
              onSent={sent}
              onSendFailed={sendFailed}
            />
          ) : notice ? null : (
            <div className="mail-placeholder">{t("Select a conversation to read it.")}</div>
          )}
        </div>
      </div>
    </main>
  );
}
