import { useState } from "react";
import type { MailAudience, MailComment } from "../../api";
import { MailAudienceSelect } from "./MailWriting";
import { useT } from "../../i18n";
import { Icon } from "../Icon";
import type { MailNotes } from "./mailWork";

/** Where the reader is in the open conversation: the message they clicked or selected in,
 *  and the passage selected there, "" after a plain click. `pick` then takes the paragraph
 *  they clicked in and gives its text. */
export interface Picked {
  messageId: string;
  quote: string;
  pick?: () => string;
}

/** The column beside the email: a comment on each passage that needs an answer, one note
 *  for anything else, and the button that has Mimi write the reply from them. */
export function MailComments({
  comments,
  audience,
  onAudience,
  note,
  picked,
  fresh = -1,
  ready,
  writing,
  locked,
  error,
  onAdd,
  onChange,
  onWrite,
  sourcePanel, hasContext, pending,
}: {
  comments: MailComment[];
  audience?: MailAudience;
  onAudience?: (value: MailAudience) => void;
  note: string;
  picked: Picked | null;
  /** Which comment was added just now, so the cursor goes straight into its note. */
  fresh?: number;
  /** The saved comments have loaded, so adding to them cannot replace them. */
  ready: boolean;
  writing: boolean;
  /** A reply is being written or sent. Nothing here can change until that has ended: a
   *  note typed during a send would be saved after the send had cleared the comments. */
  locked: boolean;
  error: string;
  /** Comment on this passage. The same call the Comment button inside the email makes. */
  onAdd: (from: Picked) => void;
  onChange: (next: MailNotes) => void;
  onWrite: () => void;
  sourcePanel?: React.ReactNode;
  hasContext?: boolean;
  pending?: boolean;
}) {
  const t = useT();
  // Pressing a button can clear the selection in the email before the click arrives. What
  // was selected when the press began is held until the press ends, and is what gets
  // commented on.
  const [held, setHeld] = useState<Picked | null>(null);
  const from = held ?? picked;
  const taken = !!from && comments.some((c) => c.message_id === from.messageId && c.quote === from.quote);
  const noted = hasContext || !!note.trim() || comments.some((c) => c.note.trim());

  const read = (at: Picked) => ({ messageId: at.messageId, quote: at.quote || at.pick?.() || "" });
  const add = () => {
    setHeld(null);
    // Reached from the keyboard there was no press, so the paragraph is read now.
    const chosen = from && read(from);
    if (chosen?.quote && !taken) onAdd(chosen);
  };
  const setNote = (index: number, value: string) =>
    onChange({ comments: comments.map((c, i) => (i === index ? { ...c, note: value } : c)), note });
  const remove = (index: number) => onChange({ comments: comments.filter((_, i) => i !== index), note });

  return (
    <aside className="mail-side" data-testid="mail-comments" aria-label={t("Comments")}>
      <h3 className="mail-side-title">{t("Comments")}</h3>
      <p className="mail-side-hint">{t("Click a paragraph in the email, or select a few words, then press Comment.")}</p>
      <button
        className="btn sm"
        data-testid="mail-comment-add"
        disabled={!ready || locked || !(from?.quote || from?.pick) || taken}
        onPointerDown={() => setHeld(picked && read(picked))}
        onPointerLeave={() => setHeld(null)}
        onPointerCancel={() => setHeld(null)}
        onClick={add}
      >
        {t("Comment")}
      </button>
      {comments.map((comment, index) => (
        <div className="mail-comment" key={index} data-testid="mail-comment">
          {/* The sender's words, not the app's: never run through the translator. */}
          <blockquote className="mail-comment-quote" data-testid="mail-comment-quote" data-no-translate>{comment.quote}</blockquote>
          <textarea
            className="tmpl-input mail-comment-note"
            data-testid="mail-comment-note"
            rows={2}
            autoFocus={index === fresh}
            disabled={locked}
            maxLength={4000}
            placeholder={t("What should the reply say about this?")}
            aria-label={t("What should the reply say about this?")}
            value={comment.note}
            onChange={(event) => setNote(index, event.target.value)}
          />
          <button
            className="mail-comment-remove"
            data-testid="mail-comment-remove"
            aria-label={`${t("Remove comment")}: ${comment.quote.slice(0, 60)}`}
            title={t("Remove comment")}
            disabled={locked}
            onClick={() => remove(index)}
          >
            <Icon name="trash" size={13} />
          </button>
        </div>
      ))}
      <label className="mail-side-label">
        {t("Anything else the reply should say")}
        <textarea
          className="tmpl-input mail-comment-note"
          data-testid="mail-free-note"
          rows={2}
          disabled={!ready || locked}
          maxLength={4000}
          value={note}
          onChange={(event) => onChange({ comments, note: event.target.value })}
        />
      </label>
      {sourcePanel}
      {audience && onAudience && <MailAudienceSelect value={audience} onChange={onAudience} disabled={locked} />}
      {error && <div className="mail-error" role="alert" data-testid="mail-comments-error">{t(error)}</div>}
      <button className="btn-primary" data-testid="mail-write-reply" disabled={!ready || pending || locked} onClick={onWrite}>
        {writing ? t("Writing the reply…") : t("Write reply")}
      </button>
      {!noted && !pending && (
        <p className="mail-side-hint" data-testid="mail-write-hint">
          {t("With no notes, Mimi writes a first draft from the email alone. Nothing is sent.")}
        </p>
      )}
    </aside>
  );
}
