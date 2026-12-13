import { useEffect, useMemo, useState, type RefObject } from "react";
import { readArtifact } from "../api";
import { useT } from "../i18n";
import { previewBlocks, reviewRows, type Revision } from "./officeRevision";
import "./RevisionReview.css";

interface Props {
  reviews: Revision[];
  sessionId: string;
  html: string;
  word: boolean;
  preview: RefObject<HTMLDivElement | null>;
  busy: boolean;
  onOpen?: (path: string) => void;
  onFollowUp?: (text: string, at?: number) => void;
}

export function RevisionReview(props: Props) {
  const { reviews } = props;
  const t = useT();
  const [selected, select] = useState<number>();
  const review = reviews.find((r) => r.position === selected) ?? reviews[0];
  return (
    <div className="revision-review" data-testid="revision-review">
      {reviews.length > 1 && (
        <select
          aria-label={t("Review round")}
          value={review.position}
          onChange={(e) => select(Number(e.target.value))}
        >
          {reviews.map((r, i) => <option key={r.position} value={r.position}>
            {t("Review {n}").replace("{n}", String(reviews.length - i))}, {(r.copy || r.source).split("/").pop()}
          </option>)}
        </select>
      )}
      <Round key={review.position} {...props} review={review} />
    </div>
  );
}

function Round({ review, sessionId, html, word, preview, busy, onOpen, onFollowUp }: Props & { review: Revision }) {
  const t = useT();
  const [baseline, setBaseline] = useState<{ path: string; blocks?: Map<number, string> }>();
  const { source, copy, viewingCopy } = review;
  const current = useMemo(() => previewBlocks(html, word), [html, word]);
  useEffect(() => {
    if (!viewingCopy) return;
    let live = true;
    // Reuse the same session-scoped, read-only preview endpoint. Losing access
    // to the original leaves the comments open instead of trusting Mimi's prose.
    readArtifact(sessionId, source).then((original) => {
      if (!live) return;
      const blocks = original.ok && original.kind === (word ? "docx" : "slides") && original.content
        ? previewBlocks(original.content, word) : undefined;
      setBaseline({ path: source, blocks });
    }).catch(() => { if (live) setBaseline({ path: source }); });
    return () => { live = false; };
  }, [sessionId, source, viewingCopy, word]);

  const loading = viewingCopy && baseline?.path !== source;
  const rows = reviewRows(review, current, loading ? undefined : baseline?.blocks);
  const addressed = rows.filter((row) => row.addressed).length;
  const questions = rows.filter((row) => row.answer?.question).length;
  const unverified = rows.length - addressed - questions;
  const summary = [
    addressed ? t("{count} addressed").replace("{count}", String(addressed)) : "",
    questions === 1 ? t("1 needs clarification")
      : questions ? t("{count} need clarification").replace("{count}", String(questions)) : "",
    unverified ? t("{count} open").replace("{count}", String(unverified)) : "",
  ].filter(Boolean).join(", ");
  const jump = (at: number) => {
    const selector = word ? `[data-p="${at - 1}"]` : `[data-slide="${at}"]`;
    const el = preview.current?.querySelector<HTMLElement>(".artifact-doc " + selector);
    if (!el) return;
    preview.current?.querySelector(".revision-target")?.classList.remove("revision-target");
    el.classList.add("revision-target");
    el.tabIndex = -1;
    el.focus({ preventScroll: true });
    el.scrollIntoView?.({ block: "center" });
  };

  const original = !viewingCopy && !!copy;
  return (
    <>
    {original && onOpen && (
      <button className="link" onClick={() => onOpen(copy)}>
        {t("Review changes")}<span className="revision-copy">{copy.split("/").pop()}</span>
      </button>
    )}
    <details open={!original}>
      <summary>
        <strong>{original ? t("Original comments") : t("Review changes")}</strong>{" "}
        <span role="status">{original ? rows.length : loading ? t("Checking changes…") : busy && !viewingCopy ? t("Waiting for Mimi…") : summary}</span>
      </summary>
      {viewingCopy && !loading && unverified > 0 && (
        <p className="revision-hint">{baseline?.blocks
          ? t("Open comments have no confirmed text change. Check these in the file.")
          : t("The original file is unavailable. Check changes in the revised file.")}</p>
      )}
      <ol>
        {rows.map(({ comment, at, answer, addressed }, i) => {
          const label = at ? (word ? t("Paragraph {n}") : t("Slide {n}")).replace("{n}", String(at)) : "";
          return (
            <li key={i}>
              <div className="revision-actions">
                <span className={addressed ? "revision-done" : ""}>
                  {comment.number}. {addressed ? t("Addressed") : answer?.question ? t("Needs clarification") : original ? "" : t("Open")}
                </span>
                {at && <button className="link" onClick={() => jump(at)}>{label}</button>}
                {!original && onFollowUp && (
                  <button className="link" disabled={busy}
                    onClick={() => onFollowUp(comment.text, at)}>
                    {answer?.question ? t("Reply") : t("Follow up")}
                  </button>
                )}
              </div>
              <p>{comment.text}</p>
              {!original && answer?.summary && <p className="revision-answer">{answer.summary}</p>}
              {addressed && answer?.quote && <p className="revision-quote">“{answer.quote}”</p>}
            </li>
          );
        })}
      </ol>
    </details>
    </>
  );
}
