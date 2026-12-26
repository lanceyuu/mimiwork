import { MailSourcesPanel, type MailSources } from "./MailSourcesPanel";
import { useEffect, useRef, useState } from "react";
import type { MailDraft, MailDraftFields, MailQuestion } from "../../api";
import { useT } from "../../i18n";
import { ConfirmDialog } from "../ConfirmDialog";
import { Icon } from "../Icon";
import { ReportProblem } from "../ReportProblem";
import { MailAddressField } from "./MailAddressField";
import { MailAudienceSelect, MailFollowUp } from "./MailWriting";
import { useMailbox } from "./mailbox";
import { fileSize, senderName } from "./MailList";
import { isUntouched, useMailDraft, type MailBusy, type OnSent } from "./mailWork";

// Words that promise a file, in the languages of the app, to catch one that was forgotten.
const PROMISES_FILE =
  /\b(?:attached|attachment|enclosed|vedlagt|vedlegg|adjunt[oa]s?|anbei|anhang|anexos?)\b|angehängt|ci-jointe?|pi[èe]ces? jointe|附件|添付|مرفق/i;
// What Mimi leaves for the user to fill in ("[confirm the date]"). A reply cannot be sent
// with one in it.
const GAP =
  /\[(?:(?:confirm|choose|provide|decide|insert|specify|enter|add|fill in|your|Mimi:|TBD|TODO)\b[^\]\n]{0,180}|(?:date|time|name|amount|deadline|link|location))\]/i;
// Other words in brackets, "[number of people]" say, may be meant: they are pointed out.
const BRACKETS = /\[[^\]\n\d][^\]\n]{3,180}\](?!\()/;

/** Files dragged over any part of the window go to the open message: true while they are. */
function useDroppedFiles(active: boolean, take: (files: FileList) => void): boolean {
  const [over, setOver] = useState(false);
  const taking = useRef(take);
  taking.current = take;
  useEffect(() => {
    if (!active) return;
    let timer = 0;
    const end = () => {
      window.clearTimeout(timer);
      setOver(false);
      document.body.classList.remove("files-over");
    };
    const hover = (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      setOver(true);
      // An email on screen is a page of its own and would keep the drag to itself.
      document.body.classList.add("files-over");
      // This is repeated for as long as the files are over the window. "Left" is reported
      // at the edge of every element, so silence is the surer sign that they are gone.
      window.clearTimeout(timer);
      timer = window.setTimeout(end, 800);
    };
    const drop = (event: DragEvent) => {
      end();
      if (!event.dataTransfer?.files.length) return;
      event.preventDefault();
      taking.current(event.dataTransfer.files);
    };
    // A drag that begins right over an email, from a window lying on top of the app, is
    // never reported here. Files come from another program, so emails step aside for as
    // long as the app is not the one in front. Asked on a timer: with the cursor inside an
    // email, the window does not say that it lost the focus.
    const aside = window.setInterval(
      () => document.body.classList.toggle("files-from-outside", !document.hasFocus()), 250);
    window.addEventListener("dragover", hover);
    window.addEventListener("drop", drop);
    return () => {
      end();
      window.clearInterval(aside);
      document.body.classList.remove("files-from-outside");
      window.removeEventListener("dragover", hover);
      window.removeEventListener("drop", drop);
    };
  }, [active]);
  return over;
}

/** Why the last thing asked of a draft did not happen. */
export function MailDraftError({ error, report }: { error: string; report: boolean }) {
  const t = useT();
  if (!error) return null;
  return (
    <div className="mail-error" role="alert" data-testid="mail-draft-error">
      {t(error)}
      {report && <ReportProblem error={error} context="mail reply" />}
    </div>
  );
}

/** The draft editor, for a reply and for a new message. It holds nothing itself: every
 *  keystroke goes to `onEdit`, which saves it. */
export function MailComposer({
  draft, suggestedFile,
  busy,
  saving,
  onRetry,
  onEdit,
  onSend,
  onDiscard,
  onRewrite,
  question,
  onAnswer,
  onDismiss,
  older = false,
  onRestore,
  focus = false,
  attaching = false,
  onAttach,
  onDetach,
}: {
  draft: MailDraft;
  suggestedFile?: MailSources["file"];
  busy: MailBusy;
  saving?: boolean;
  onRetry?: () => void;
  onEdit: (fields: MailDraftFields) => void;
  onSend: () => void;
  onDiscard: () => void;
  /** Have Mimi write the message, or write it again, with a line on what or how. */
  onRewrite?: (guidance: string) => void;
  question?: MailQuestion;
  onAnswer?: (choice: string) => void;
  onDismiss?: () => void;
  /** The conversation has a newer message than the one this reply answers. */
  older?: boolean;
  /** Put back what was in the editor before Mimi wrote over it; absent when there is nothing to put back. */
  onRestore?: () => void;
  /** The user just asked for this editor, so the cursor goes where they will type first. */
  focus?: boolean;
  /** Files are on their way to the draft. */
  attaching?: boolean;
  onAttach?: (files: File[]) => void;
  onDetach?: (id: string) => void;
}) {
  const t = useT();
  const { account } = useMailbox();
  const [guidance, setGuidance] = useState("");
  const [asking, setAsking] = useState(false);
  const [review, setReview] = useState<MailDraft | null>(null);
  const box = useRef<HTMLElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const reviewing = review === draft;
  const locked = busy !== "" || reviewing;
  const gap = GAP.test(draft.body);
  const gaps = gap || BRACKETS.test(draft.body);
  // A new message may hold brackets on purpose, so nothing in it blocks sending.
  const unfinished = draft.reply && gap;
  const files = draft.files ?? [];
  const blank = !draft.body.trim();
  const canSend = !locked && !attaching && !question && !unfinished && !!draft.to.trim();
  const take = (list: FileList) => { if (!locked && !attaching) onAttach?.(Array.from(list)); };
  const over = useDroppedFiles(!!onAttach && !locked && !attaching, take);
  // It opens beneath the conversation, which can be below the bottom of the window. Files
  // that are dragged in bring it back into view.
  useEffect(() => box.current?.scrollIntoView?.({ block: "nearest" }), [over]);
  const address = (name: "to" | "cc", label: string, first = false) => (
    <MailAddressField label={label} testId={`mail-draft-${name}`} disabled={locked} value={draft[name]}
      autoFocus={first} onChange={(value) => onEdit({ [name]: value })} />
  );

  return (
    <section
      ref={box}
      className="mail-composer"
      data-testid="mail-composer"
      aria-label={draft.reply ? t("Reply") : t("New message")}
      onKeyDown={(event) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && canSend) {
          event.preventDefault();
          setReview(draft);
        }
      }}
    >
      {over && <div className="mail-drop" data-testid="mail-drop">{t("Drop files here")}</div>}
      {draft.interrupted && (
        <div className="mail-error" role="alert" data-testid="mail-draft-interrupted">
          {t("A send was interrupted. Check Sent before sending again.")}
        </div>
      )}
      {draft.reply && draft.answers && (
        <div className="mail-composer-answers">
          {t("In reply to")} <span data-no-translate>{senderName(draft.answers)}</span>
        </div>
      )}
      {older && (
        <div className="mail-note mail-composer-older" role="status" data-testid="mail-draft-older">
          {t("This reply answers an earlier message in the conversation. To answer the newest one, discard it and start again.")}
        </div>
      )}
      {account && <div className="mail-field"><span>{t("From")}</span><bdi data-no-translate>{account}</bdi></div>}
      {address("to", t("To"), focus && !draft.to)}
      {address("cc", t("Cc"))}
      <label className="mail-field">
        <span>{t("Subject")}</span>
        <input
          className="tmpl-input"
          data-testid="mail-draft-subject"
          disabled={locked}
          autoFocus={focus && !!draft.to && !draft.subject}
          value={draft.subject}
          onChange={(event) => onEdit({ subject: event.target.value })}
        />
      </label>
      {draft.drive_file ? <div className="mail-side-hint">
        <span data-no-translate>{t("Attached from Drive")}, {draft.drive_file.name}, {draft.drive_file.account}</span>
        <button className="btn sm ml-2" disabled={locked} onClick={() => onEdit({drive_file: null})}>{t("Remove")}</button>
      </div> : suggestedFile && <button className="btn sm self-start" disabled={locked}
        onClick={() => onEdit({drive_file: suggestedFile})}>{t("Attach")} <span data-no-translate>{suggestedFile.name}</span></button>}
      {question && onAnswer && onDismiss && (
        <MailFollowUp key={question.id} question={question} busy={locked} onAnswer={onAnswer} onDismiss={onDismiss} />
      )}
      {gaps && !question && (
        <p className="mail-side-hint" role="status" data-testid="mail-gaps">{t("Fill in the details in brackets before you send.")}</p>
      )}
      <textarea
        className="tmpl-input mail-draft-body"
        data-testid="mail-draft-body"
        rows={10}
        disabled={locked}
        aria-label={t("Message")}
        autoFocus={focus && !!draft.to && !!draft.subject}
        value={draft.body}
        onChange={(event) => onEdit({ body: event.target.value })}
        onPaste={(event) => {
          // A screenshot has no text. Words copied from a document can bring a picture of
          // themselves along, and there the words are what was meant.
          if (!event.clipboardData.files.length || event.clipboardData.getData("text/plain")) return;
          event.preventDefault();
          take(event.clipboardData.files);
        }}
      />
      {files.length > 0 && (
        <ul className="mail-attachments" data-testid="mail-draft-files">
          {files.map((file) => (
            <li key={file.id}>
              <Icon name="file" size={13} />
              <span className="mail-attachment-name" data-no-translate>{file.name}</span>
              <span className="mail-attachment-size">{fileSize(file.size)}</span>
              <button className="mail-inline-link" disabled={locked || attaching} aria-label={`${t("Remove")}: ${file.name}`}
                onClick={() => onDetach?.(file.id)}>{t("Remove")}</button>
            </li>
          ))}
        </ul>
      )}
      {draft.reply && (
        <p className="mail-side-hint">{t("The original message will be quoted beneath your reply.")}</p>
      )}
      {draft.forward && (
        <details className="mail-passed-on" data-testid="mail-passed-on">
          <summary>{t("The message you are forwarding goes beneath your text, as plain text.")}</summary>
          <div className="mail-review-text" data-no-translate>{draft.quote}</div>
        </details>
      )}
      <div className="mail-composer-actions">
        <button className="btn-primary sm" data-testid="mail-send" disabled={!canSend} onClick={() => setReview(draft)}>
          {busy === "sending" ? t("Sending…") : t("Review and send")}
        </button>
        {onAttach && (
          <>
            <button className="btn sm" data-testid="mail-attach" disabled={locked || attaching} onClick={() => picker.current?.click()}>
              {attaching ? t("Attaching…") : t("Attach files")}
            </button>
            <input ref={picker} type="file" multiple hidden data-testid="mail-attach-input" onChange={(event) => {
              if (event.target.files) take(event.target.files);
              // The same file can be chosen again after it was removed.
              event.target.value = "";
            }} />
          </>
        )}
        <button className="btn sm" data-testid="mail-discard" disabled={locked}
          onClick={() => (isUntouched(draft) ? onDiscard() : setAsking(true))}>
          {t("Discard")}
        </button>
        <span role="status" className="text-[12px] text-muted" data-testid="mail-save-state">
          {saving ? t("Saving…") : onRetry
            ? <button className="link" disabled={locked} onClick={onRetry}>{t("Retry save")}</button>
            : t("Saved")}
        </span>
        {onRewrite && !question && (
          <form
            className="mail-rewrite"
            onSubmit={(event) => {
              event.preventDefault();
              onRewrite(guidance);
            }}
          >
            <input
              className="tmpl-input"
              data-testid="mail-rewrite-guidance"
              disabled={locked}
              maxLength={1000}
              placeholder={t(blank ? "Tell Mimi what it should say" : "How should it change? Shorter, warmer…")}
              aria-label={t(blank ? "Tell Mimi what it should say" : "How should it change? Shorter, warmer…")}
              value={guidance}
              onChange={(event) => setGuidance(event.target.value)}
            />
            {/* A reply can be started from the email alone. A new message needs a word on what it is for. */}
            <button className="btn sm" data-testid="mail-rewrite" disabled={locked || (blank && !draft.reply && !guidance.trim())}>
              {busy === "writing" ? t("Writing…") : t(blank ? "Write it for me" : "Rewrite")}
            </button>
          </form>
        )}
        {onRestore && (
          <button className="mail-inline-link" data-testid="mail-restore" disabled={locked} onClick={onRestore}>
            {t("Put back what I had written")}
          </button>
        )}
      </div>
      {reviewing && (
        <ConfirmDialog
          title={t("Review message")}
          destructive={false}
          confirmLabel={t("Send")}
          onCancel={() => setReview(null)}
          onConfirm={() => { setReview(null); onSend(); }}
        >
          <div className="mail-review" data-testid="mail-review" tabIndex={0}>
            {draft.interrupted && <p className="mail-error">{t("A send was interrupted. Check Sent before sending again.")}</p>}
            {older && <p className="mail-error">{t("This reply answers an earlier message in the conversation. To answer the newest one, discard it and start again.")}</p>}
            <dl>
              {account && <><dt>{t("From")}</dt><dd data-no-translate>{account}</dd></>}
              <dt>{t("To")}</dt><dd data-no-translate>{draft.to}</dd>
              {draft.cc.trim() && <><dt>{t("Cc")}</dt><dd data-no-translate>{draft.cc}</dd></>}
              <dt>{t("Subject")}</dt><dd data-no-translate>{draft.subject.trim() || t("No subject")}</dd>
            </dl>
            {files.length || draft.drive_file ? (
              <ul className="mail-attachments" data-testid="mail-review-files">
                {files.map((file) => (
                  <li key={file.id}>
                    <Icon name="file" size={13} />
                    <span className="mail-attachment-name" data-no-translate>{file.name}</span>
                    <span className="mail-attachment-size">{fileSize(file.size)}</span>
                  </li>
                ))}
                {draft.drive_file && (
                  <li>
                    <Icon name="file" size={13} />
                    <span className="mail-attachment-name" data-no-translate>{draft.drive_file.name}</span>
                    <span className="mail-attachment-size" data-no-translate>
                      Google Drive, {draft.drive_file.account}, {new Date(draft.drive_file.modified).toLocaleString()}
                    </span>
                  </li>
                )}
              </ul>
            ) : PROMISES_FILE.test(draft.body) ? (
              <p className="mail-error">{t("Your message mentions a file, and none is attached.")}</p>
            ) : (
              <p className="text-muted">{t("No attachments")}</p>
            )}
            {gaps && <p className="mail-error">{t("Fill in the details in brackets before you send.")}</p>}
            <div className="mail-review-text" data-no-translate>{draft.body.trim() ? draft.body : t("Empty message")}</div>
            {draft.quote && <details>
              <summary>{t(draft.forward ? "Forwarded message" : "Original message")}</summary>
              <div className="mail-review-text text-muted" data-no-translate>{draft.quote}</div>
            </details>}
          </div>
        </ConfirmDialog>
      )}
      {asking && (
        <ConfirmDialog
          title={t("Discard this draft?")}
          body={t("It will be deleted from MimiWork. Nothing has been sent.")}
          confirmLabel={t("Discard")}
          onConfirm={() => {
            setAsking(false);
            onDiscard();
          }}
          onCancel={() => setAsking(false)}
        />
      )}
    </section>
  );
}

// A draft opened by itself has no comments column, so no comments waiting to be saved.
const nothingToSave = async () => true;

/** A draft opened by itself from the Drafts tab: a new message, or a reply whose
 *  conversation is no longer in the inbox. */
export function MailDraftPane({
  id,
  asked = false,
  onSent,
  onSendFailed,
  onClosed,
}: {
  id: string;
  /** The user just started it, so the cursor goes into it. One opened from the list waits,
   *  unless nobody is named in it yet. */
  asked?: boolean;
  onSent: OnSent;
  onSendFailed: (reason: string) => void;
  /** The draft was discarded. */
  onClosed: () => void;
}) {
  const t = useT();
  const work = useMailDraft(id, nothingToSave, onSent, onSendFailed);
  const answer = { folder: "", uid: 0, message_id: "" };
  return (
    <div className="mail-reader" data-testid="mail-draft-pane">
      <MailDraftError error={work.error} report={work.modelFailed} />
      {work.draft?.reply && <MailAudienceSelect value={work.audience} onChange={work.setAudience} disabled={work.busy !== ""} />}
      {work.draft ? (
        <MailComposer
          question={work.question}
          onAnswer={(choice) => work.question && void work.write(answer, "", {
            question: work.question.prompt, answer: choice,
          })}
          onDismiss={work.dismissQuestion}
          suggestedFile={work.sources.file}
          draft={work.draft}
          busy={work.busy}
          saving={work.saving}
          onRetry={work.retrySave}
          onEdit={work.edit}
          attaching={work.attaching}
          onAttach={(files) => void work.attach(files)}
          onDetach={(file) => void work.detach(file)}
          focus={asked || !work.draft.to}
          onSend={() => void work.send()}
          onDiscard={() => void work.discard().then((gone) => gone && onClosed())}
          // The comments made on the conversation are still kept, so the reply can be rewritten.
          onRewrite={(guidance) => void work.write(answer, guidance)}
          onRestore={work.canRestore ? work.restore : undefined}
        />
      ) : (
        !work.error && <div className="mail-note">{t("Loading…")}</div>
      )}
      {work.draft && <MailSourcesPanel attachmentOnly={!work.draft.reply} value={work.sources}
        onChange={work.setSources} disabled={work.busy !== ""} />}
    </div>
  );
}
