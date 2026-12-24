import { MailSourcesPanel } from "./MailSourcesPanel";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useMailbox } from "./mailbox";
import {
  type MailComment,
  type MailDraft,
  type MailDraftFields,
  type MailEnvelope,
  type MailMessage,
  type MailThread,
} from "../../api";
import { useT } from "../../i18n";
import { showInFolderLabel } from "../../tauri";
import { Icon } from "../Icon";
import { MailComments, type Picked } from "./MailComments";
import { MailComposer, MailDraftError } from "./MailComposer";
import { MailFrame } from "./MailFrame";
import { useMailKeys } from "./mailKeys";
import { fileSize, formatMailDate, senderName } from "./MailList";
import { OFFLINE, useMailComments, useMailDraft, type OnSent } from "./mailWork";

/** What the reader is showing: a conversation from the inbox, one message from search, or
 *  a draft by itself. `row` is the search result, or the draft, that a conversation was
 *  opened from: two results can belong to one conversation. */
export type Opened =
  | { kind: "thread"; key: string; row?: string }
  | { kind: "message"; folder: string; uid: number }
  /** `asked`: the user just started it from an email, so the cursor goes into it. */
  | { kind: "draft"; id: string; asked?: boolean };

const messageId = (m: { folder: string; uid: number }) => `${m.folder}/${m.uid}`;

/** One message. Its body is fetched the first time it is opened, not before. */
function MessageCard({
  folder,
  uid,
  summary,
  open,
  onToggle,
  alone = false,
  comments,
  onSelect,
  onComment,
  onForward,
  onWrite,
  chosen,
  onLoaded,
}: {
  folder: string;
  uid: number;
  summary?: MailEnvelope;
  open: boolean;
  onToggle?: () => void;
  /** A search result: shown by itself, and marked read by itself. A conversation is
   *  marked as a whole. */
  alone?: boolean;
  /** The conversation's comments; the ones on this message are highlighted in it. */
  comments: MailComment[];
  /** Told what is selected in this message whenever that changes, and whether the reader
   *  has clicked into it. */
  onSelect: (messageId: string, quote: string, caret: boolean, pick: () => string) => void;
  /** Comment on this passage of this message; absent while comments cannot be added. */
  onComment?: (messageId: string, quote: string) => void;
  /** Given for an earlier message of a conversation: the newest is forwarded from above. */
  onForward?: () => void;
  /** Start the message a link in this one asks for; absent while none can be started. */
  onWrite?: (asked: MailDraftFields) => void;
  /** The Message-ID of the message holding the selection to comment on, or null. */
  chosen: string | null;
  onLoaded?: (message: MailMessage) => void;
}) {
  const t = useT();
  const { client: { getMailMessage, markMailMessageRead, revealMailAttachment, saveMailAttachment } } = useMailbox();
  const [message, setMessage] = useState<MailMessage | null>(null);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<Record<number, { note: string; path?: string }>>({});

  useEffect(() => {
    if (!open || message || error) return;
    let alive = true;
    getMailMessage(folder, uid)
      .then((reply) => {
        if (!alive) return;
        if (!reply.ok) return setError(reply.error || OFFLINE);
        setMessage(reply);
        onLoaded?.(reply);
        if (alone) void markMailMessageRead(folder, uid).catch(() => undefined);
      })
      .catch(() => alive && setError(OFFLINE));
    return () => {
      alive = false;
    };
  }, [open, message, error, folder, uid, alone, onLoaded, getMailMessage, markMailMessageRead]);

  const save = async (index: number) => {
    const reply = await saveMailAttachment(folder, uid, index).catch(() => ({ ok: false, error: OFFLINE, path: "" }));
    const note = reply.ok ? `${t("Saved to")} ${reply.path}` : t(reply.error || OFFLINE);
    setSaved((notes) => ({ ...notes, [index]: { note, path: reply.ok ? reply.path : undefined } }));
  };
  const reveal = async (index: number, path: string) => {
    const reply = await revealMailAttachment(path).catch(() => ({ ok: false, error: OFFLINE }));
    if (!reply.ok) setSaved((notes) => ({ ...notes, [index]: { note: t(reply.error || OFFLINE) } }));
  };

  const id = message?.message_id ?? "";
  const quotes = useMemo(() => comments.filter((c) => c.message_id === id).map((c) => c.quote), [comments, id]);
  const select = useCallback(
    (quote: string, caret: boolean, pick: () => string) => onSelect(id, quote, caret, pick), [onSelect, id],
  );

  const shown = message ?? summary;
  return (
    <article className={"mail-message" + (open ? " open" : "")} data-testid="mail-message">
      <button className="mail-message-head" onClick={onToggle} disabled={!onToggle} aria-expanded={open}>
        <span className="mail-message-from">{shown ? senderName(shown.from) : ""}</span>
        <span className="mail-message-date">{shown ? formatMailDate(shown.date, true) : ""}</span>
      </button>
      {open && shown && (
        <div className="mail-message-to">
          {t("To")}: {[shown.to, shown.cc].filter(Boolean).join(", ")}
          {onForward && (
            <button className="mail-inline-link" data-testid="mail-forward-this" onClick={onForward}>{t("Forward this message")}</button>
          )}
        </div>
      )}
      {open && error && <div className="mail-error" role="alert">{t(error)}</div>}
      {open && !message && !error && <div className="mail-note">{t("Loading…")}</div>}
      {open && message && message.attachments.length > 0 && (
        <ul className="mail-attachments" data-testid="mail-attachments">
          {message.attachments.map((file, index) => (
            <li key={index}>
              <Icon name="file" size={13} />
              <span className="mail-attachment-name">{file.filename}</span>
              <span className="mail-attachment-size">{fileSize(file.size)}</span>
              <button className="btn sm" data-testid="mail-attachment-save" onClick={() => save(index)}>
                {t("Save")}
              </button>
              {saved[index] && (
                <span className="mail-attachment-note" role="status">{saved[index].note}</span>
              )}
              {saved[index]?.path && (
                <button className="mail-inline-link" data-testid="mail-attachment-reveal" onClick={() => void reveal(index, saved[index].path!)}>
                  {t(showInFolderLabel())}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {open && message && (
        <MailFrame
          html={message.html}
          text={message.text}
          quotes={quotes}
          onSelect={select}
          onComment={onComment && ((quote) => onComment(id, quote))}
          onWrite={onWrite}
          chosen={chosen === id}
        />
      )}
    </article>
  );
}

/** The middle pane and the comments beside it. Give it a `key` that names what is open,
 *  so each opening starts fresh. */
export function MailReader({
  opened,
  canArchive,
  canBin,
  onArchive,
  onBin,
  onRestore,
  onUnread,
  onChanged,
  onDrafts,
  onStarted,
  onSent,
  onSendFailed,
}: {
  opened: Exclude<Opened, { kind: "draft" }>;
  canArchive: boolean;
  canBin: boolean;
  onArchive: (key: string) => void;
  onBin: (key: string) => void;
  /** Given when the one message shown is in the bin: put it back in the inbox. */
  onRestore?: () => void;
  onUnread: (key: string) => void;
  /** The reader changed something the list shows (it marked the conversation read). */
  onChanged: () => void;
  /** A draft was started or discarded, so the Drafts tab is out of date. */
  onDrafts: () => void;
  /** A message of its own was started from here, a forward or one to an address in the
   *  email: open it. */
  onStarted: (draft: string) => void;
  /** The reply went. `note` is "" unless there is something to add ("no copy in Sent"). */
  onSent: OnSent;
  /** A send failed after this reader was left; here is why. */
  onSendFailed: (reason: string) => void;
}) {
  const t = useT();
  const { client: { getMailThread, markMailThread } } = useMailbox();
  const [thread, setThread] = useState<MailThread | null>(null);
  const [alone, setAlone] = useState<MailMessage | null>(null);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [picked, setPicked] = useState<Picked | null>(null);
  const [fresh, setFresh] = useState(-1);
  // The reply was asked for just now, so the cursor goes into it. One that was here
  // already waits: typing must not land in it because a conversation was opened.
  const [asked, setAsked] = useState(false);
  const key = opened.kind === "thread" ? opened.key : "";

  useEffect(() => {
    if (!key) return;
    let alive = true;
    getMailThread(key)
      .then((reply) => {
        if (!alive) return;
        if (!reply.ok) return setError(reply.error || OFFLINE);
        setThread(reply);
        // Open what has not been read, and always the newest.
        const last = reply.messages.length - 1;
        setExpanded(new Set(reply.messages.filter((m, i) => m.unread || i === last).map(messageId)));
        if (reply.messages.some((m) => m.unread)) {
          void markMailThread(key, true).then(onChanged).catch(() => undefined);
        }
      })
      .catch(() => alive && setError(OFFLINE));
    return () => {
      alive = false;
    };
  }, [key, onChanged, getMailThread, markMailThread]);

  // A search result is one message; its conversation, and the reply to it, are known
  // once it has loaded.
  const conversation = thread?.key ?? alone?.thread_key ?? "";
  const answer =
    thread?.answer ?? (alone ? { folder: alone.folder, uid: alone.uid, message_id: alone.message_id } : null);
  const notes = useMailComments(conversation);
  const work = useMailDraft(thread?.draft ?? alone?.draft ?? "", notes.flush, onSent, onSendFailed);
  // The conversation has moved on since this reply was started.
  const older =
    !!work.draft && !!answer?.message_id && !!work.draft.answers_id && work.draft.answers_id !== answer.message_id;

  const select = useCallback((id: string, quote: string, caret: boolean, pick: () => string) => {
    // Each message has its own frame and its own selection. The newest selection, or
    // click, wins, and a frame that stops having one only clears what was its own.
    setPicked((now) => (quote || caret ? { messageId: id, quote, pick } : now?.messageId === id ? null : now));
  }, []);

  // The one way a comment is added, from the button inside the email or the one beside it.
  const canComment = !!answer && notes.loaded && work.busy === "";
  const comment = (id: string, quote: string) => {
    if (!canComment || !quote) return;
    if (notes.comments.some((c) => c.message_id === id && c.quote === quote)) return;
    setFresh(notes.comments.length);
    notes.change({ comments: [...notes.comments, { message_id: id, quote, note: "" }], note: notes.note });
  };

  const toggle = (id: string) =>
    setExpanded((now) => {
      const next = new Set(now);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const newest = thread ? thread.messages[thread.messages.length - 1] : alone;
  const canReply = !!answer && !work.draft && work.busy === "";
  const start = (all: boolean) => {
    if (!answer) return;
    setAsked(true);
    void work.start(answer, all).then((made) => made && onDrafts());
  };
  const started = (made: MailDraft | null) => {
    if (!made) return;
    onDrafts();
    onStarted(made.id);
  };
  const forward = (message: { folder: string; uid: number }) => void work.forward(message).then(started);
  const writeTo = work.busy === "" ? (asked: MailDraftFields) => void work.writeTo(asked).then(started) : undefined;
  const inInbox = !!thread?.in_inbox;
  useMailKeys({
    r: canReply && (() => start(false)),
    a: canReply && (() => start(true)),
    f: !!newest && work.busy === "" && (() => forward(newest)),
    e: inInbox && canArchive && (() => onArchive(key)),
    "#": inInbox && canBin && (() => onBin(key)),
    u: inInbox && (() => onUnread(key)),
  });

  if (opened.kind === "thread") {
    if (error) return <div className="mail-error" role="alert">{t(error)}</div>;
    if (!thread) return <div className="mail-note">{t("Loading…")}</div>;
  }

  const write = (guidance: string) => answer && void work.write(answer, guidance).then(onDrafts);
  // The same words on every button, with its key.
  const action = (testId: string, label: string, letter: string, act: () => void, icon?: "archive" | "trash", off = false) => (
    <button className="btn sm" data-testid={testId} title={letter ? `${t(label)} (${letter})` : undefined} disabled={off} onClick={act}>
      {icon && <Icon name={icon} size={14} />} {t(label)}
    </button>
  );

  return (
    <div className="mail-open" data-testid="mail-reader">
      {newest && (
        <>
          <h2 className="mail-subject" data-testid="mail-subject" data-no-translate>{(thread ?? newest).subject || t("No subject")}</h2>
          <div className="mail-actions" role="toolbar" aria-label={t("Actions")}>
            {answer && !work.draft && action("mail-reply", "Reply", "R", () => start(false), undefined, !canReply)}
            {answer && !work.draft && action("mail-reply-all", "Reply all", "A", () => start(true), undefined, !canReply)}
            {action("mail-forward", "Forward", "F", () => forward(newest), undefined, work.busy !== "")}
            {inInbox && canArchive && action("mail-archive", "Archive", "E", () => onArchive(key), "archive")}
            {inInbox && canBin && action("mail-bin", "Move to bin", "#", () => onBin(key), "trash")}
            {inInbox && action("mail-unread", "Mark unread", "U", () => onUnread(key))}
            {onRestore && (
              <button className="btn sm" data-testid="mail-restore" onClick={onRestore}>
                <Icon name="inbox" size={14} /> {t("Move to inbox")}
              </button>
            )}
          </div>
        </>
      )}
      <div className="mail-work">
        <div className="mail-reader">
          {thread ? (
            thread.messages.map((m) => (
              <MessageCard
                key={messageId(m)}
                folder={m.folder}
                uid={m.uid}
                summary={m}
                open={expanded.has(messageId(m))}
                onToggle={() => toggle(messageId(m))}
                comments={notes.comments}
                onSelect={select}
                onComment={canComment ? comment : undefined}
                onForward={m === newest ? undefined : () => forward(m)}
                onWrite={writeTo}
                chosen={picked?.messageId ?? null}
              />
            ))
          ) : opened.kind === "message" ? (
            // A search result is shown alone. Archive and Bin are not offered: it may already
            // be archived, or sit in a folder Mail does not manage.
            <MessageCard
              folder={opened.folder}
              uid={opened.uid}
              open
              alone
              comments={notes.comments}
              onSelect={select}
              onComment={canComment ? comment : undefined}
              onWrite={writeTo}
              chosen={picked?.messageId ?? null}
              onLoaded={setAlone}
            />
          ) : null}
          <MailDraftError error={work.error} report={work.modelFailed} />
          {work.draft && (
            <MailComposer
              draft={work.draft}
              question={work.question}
              onAnswer={(choice) => answer && work.question && void work.write(answer, "", {
                question: work.question.prompt, answer: choice,
              }).then(onDrafts)}
              onDismiss={() => void work.dismissQuestion().then(onDrafts)}
              suggestedFile={work.sources.file}
              busy={work.busy}
              saving={work.saving}
              onRetry={work.retrySave}
              onEdit={work.edit}
              attaching={work.attaching}
              onAttach={(files) => void work.attach(files)}
              onDetach={(file) => void work.detach(file)}
              focus={asked}
              onSend={() => void work.send()}
              onDiscard={() => void work.discard().then((gone) => gone && onDrafts())}
              onRewrite={write}
              older={older}
              onRestore={work.canRestore ? work.restore : undefined}
            />
          )}
        </div>
        {answer && (
          <MailComments
            pending={!!work.question}
            hasContext={!!work.sources.slack?.length}
            sourcePanel={<MailSourcesPanel value={work.sources} onChange={work.setSources} disabled={work.busy !== ""} />}
            comments={notes.comments}
            audience={work.audience}
            onAudience={work.setAudience}
            note={notes.note}
            picked={picked}
            fresh={fresh}
            ready={notes.loaded}
            writing={work.busy === "writing" || work.busy === "starting"}
            locked={work.busy !== ""}
            error={notes.error}
            onAdd={(from) => comment(from.messageId, from.quote)}
            onChange={notes.change}
            onWrite={() => write("")}
          />
        )}
      </div>
    </div>
  );
}
