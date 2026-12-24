import { useEffect, useRef } from "react";
import { useT } from "../../i18n";
import { Icon } from "../Icon";
import { formatMailDate } from "./MailList";
import type { SentCopy } from "./mailWork";

/** The reviewed message is available before the next Sent-folder sync. */
export function MailSentCopy({ copy, from, note, onClose }: {
  copy: SentCopy;
  from: string;
  note: string;
  onClose: () => void;
}) {
  const t = useT();
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    panel.current?.focus({ preventScroll: true });
    panel.current?.scrollIntoView?.({ block: "start" });
  }, [copy]);

  return (
    <article ref={panel} tabIndex={-1} data-testid="mail-sent-copy" className="mail-reader mail-sent-copy">
      <div className="mail-sent-status">
        <Icon name="check" size={16} />
        <span role="status" data-testid="mail-notice">{note}</span>
        <time dateTime={new Date(copy.at).toISOString()}>{formatMailDate(copy.at / 1000, true)}</time>
        <button className="mail-inline-link" onClick={onClose}>{t("Close")}</button>
      </div>
      <h2 className="mail-subject" data-no-translate dir="auto">{copy.subject.trim() || t("No subject")}</h2>
      <dl>
        {from && <><dt>{t("From")}</dt><dd data-no-translate dir="auto">{from}</dd></>}
        <dt>{t("To")}</dt><dd data-no-translate dir="auto">{copy.to}</dd>
        {copy.cc.trim() && <><dt>{t("Cc")}</dt><dd data-no-translate dir="auto">{copy.cc}</dd></>}
      </dl>
      {copy.files.map((name, index) => <div key={index} className="mail-sent-file" data-no-translate>
        <Icon name="file" size={14} /> {name}
      </div>)}
      <div className="mail-review-text" data-no-translate dir="auto" data-testid="mail-sent-body">
        {copy.body.trim() ? copy.body : t("Empty message")}
      </div>
      {copy.quote && <details>
        <summary>{t("Original message")}</summary>
        <div className="mail-review-text" data-no-translate dir="auto">{copy.quote}</div>
      </details>}
    </article>
  );
}
