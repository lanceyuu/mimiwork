import { createPortal } from "react-dom";
import { useEffect } from "react";
import { getLang, useT } from "../i18n";
import { QualitatiAccountCard } from "./QualitatiAccountCard";

/** A message was sent with no model connected. Sign in right here, with the message still in the
 *  box behind; the page of providers this used to jump to is one link away. */
export function ConnectModel({
  onOwnKey,
  onClose,
}: {
  onOwnKey: () => void;
  onClose: () => void;
}) {
  const t = useT();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return createPortal(
    <div className="fixed inset-0 z-[60]" role="dialog" aria-modal="true" aria-labelledby="connect-model-title" data-testid="connect-model">
      <div className="absolute inset-0 bg-black/30 backdrop-blur-[1px]" onClick={onClose} />
      <div className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-[560px] max-w-[92vw] max-h-[88vh] overflow-y-auto rounded-xl2 border border-line bg-panel shadow-2xl p-5">
        <div className="flex items-start gap-3">
          <h2 id="connect-model-title" className="flex-1 text-[17px] font-semibold text-ink">{t("Sign in and Mimi can start")}</h2>
          <button className="btn sm" onClick={onClose}>{t("Close")}</button>
        </div>
        <p className="text-[13px] text-muted mt-1 mb-4">{t("Your message stays in the box until you send it.")}</p>
        <QualitatiAccountCard />
        {/* The China account card is written in Chinese, so only a Chinese interface shows it. */}
        {getLang() === "zh" && <QualitatiAccountCard site="cn" />}
        <button className="mt-3 text-[12.5px] text-faint hover:text-muted underline" onClick={onOwnKey} data-testid="connect-own-key">
          {t("I'll use my own API key instead (OpenAI, Anthropic, Gemini…)")}
        </button>
      </div>
    </div>,
    document.body,
  );
}
