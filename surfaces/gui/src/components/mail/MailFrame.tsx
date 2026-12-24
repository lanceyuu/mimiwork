import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MailDraftFields } from "../../api";
import { useT } from "../../i18n";
import { openExternal } from "../../tauri";
import { Icon } from "../Icon";
import { contentHeight, contentWidth, disarmEmail, focusedAddress, isParsed, releaseFocus, stillArmed } from "./disarm";
import { clearSelection, markQuotes, pickedText, selectedText, selectionSpot } from "./quote";

const MAX_HEIGHT = 20_000;
// How many times the frame may grow to fit its email. An email sized to its own window
// ("min-height: 100vh" plus padding) is a little taller every time the frame is made to
// fit it; after this many rounds the frame stops following and scrolls instead.
const MAX_GROWTHS = 12;
// The smallest an email is drawn to fit the pane. Smaller could not be read; what is
// still too wide then is reached by scrolling sideways.
const SMALLEST = 0.6;
// Below this share of its own size an email is given the whole pane first.
const TIGHT = 0.8;
// An email that is wider the more room it gets ("width: 120%") is not followed for ever.
const MAX_SHRINKS = 4;
// How often a shown email is asked what is selected in it. Short, because the Comment
// button follows a click by this much.
const SELECT_MS = 120;
// Room the Comment button needs, with the gap between it and the line it belongs to.
const BUTTON_HEIGHT = 36;
const BUTTON_WIDTH = 120;
const REMOTE_IMAGE = /<img[^>]+src\s*=\s*["']?https?:|url\(\s*["']?https?:/i;
const HIDDEN_MARKS = /[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** The message a link to an email address asks for: who it goes to, and the subject and
 *  text that some bring (an unsubscribe link works by them). Only what the editor shows is
 *  taken, so a link cannot add a hidden copy or a file. */
function messageFor(url: URL): MailDraftFields {
  const to = `to=${url.pathname.replace(/&/g, "%26")}`;
  // Read like a web form, except that here a plus sign stands for itself.
  const given = [...new URLSearchParams(`${to}&${url.search.slice(1)}`.replace(/\+/g, "%2B"))];
  const all = (field: string, between: string) =>
    given
      .filter(([name, value]) => name.toLowerCase() === field && value)
      .map(([, value]) => value.split(/\r\n?|\n/).map((line) => line.replace(HIDDEN_MARKS, "")).join("\n"))
      .join(between);
  return { to: all("to", ", "), cc: all("cc", ", "), subject: all("subject", " "), body: all("body", "\n") };
}

/** How a link's address is shown, and what the app offers for it: a web address can be
 *  handed to the browser, an email address starts the message in `write`, anything else is
 *  only shown. An address is shown as the browser itself reads it, so characters that
 *  reorder text or look like other letters cannot make it pass for another one. */
export function linkTarget(address: string): { shown: string; openable: boolean; write?: MailDraftFields } {
  try {
    const url = new URL(address);
    if (url.protocol === "mailto:") return { shown: url.pathname || url.href, openable: false, write: messageFor(url) };
    if (["http:", "https:"].includes(url.protocol)) return { shown: url.href, openable: true };
  } catch {
    // Not a full address (a bare "#top", say): shown as written, never opened.
  }
  return { shown: address.replace(HIDDEN_MARKS, ""), openable: false };
}

/** One email, shown as it was sent, in a frame where nothing can run, load or navigate. */
export function MailFrame({
  html,
  text,
  quotes = [],
  onSelect,
  onComment,
  onWrite,
  chosen = false,
}: {
  html: string;
  text: string;
  /** Passages to highlight: the ones the user has commented on. Each is one line of text. */
  quotes?: string[];
  /** Told what the reader has selected in the email whenever it changes; "" for nothing.
   *  `caret` says a plain click has put the reader in a paragraph of this email, selected
   *  text or not, and `pick` takes that paragraph and gives its text. Give it a function
   *  that stays the same between renders. */
  onSelect?: (text: string, caret: boolean, pick: () => string) => void;
  /** Given, a Comment button follows the reader's click or selection in the email, and
   *  this is told the passage when it is pressed. */
  onComment?: (quote: string) => void;
  /** Given while a new message can be started: start the one a link in the email asks for. */
  onWrite?: (asked: MailDraftFields) => void;
  /** This email holds the selection the reader will comment on. When another email takes
   *  it over, this one lets go of its own. */
  chosen?: boolean;
}) {
  const t = useT();
  const frame = useRef<HTMLIFrameElement>(null);
  const growths = useRef(0);
  const tallest = useRef(80);
  const [images, setImages] = useState(false);
  const safe = useMemo(() => disarmEmail(html, { images }), [html, images]);
  // Which document passed, or failed, the look from outside. Held as the document itself,
  // so a new email, or Show images, starts unchecked again.
  const [checked, setChecked] = useState<string | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const [height, setHeight] = useState(80);
  // Newsletters and invoices are often wider than the pane. They are drawn smaller, so the
  // whole width is seen, the way a phone does it. 1 is the email's own size.
  const [scale, setScale] = useState(1);
  const shrinks = useRef(0);
  // An email much wider than the column beside the comments gets the whole pane, with the
  // comments beneath it (`.mail-frame-wrap.wide` in styles.css). It keeps it, or the two
  // widths would call for each other for ever.
  const [wide, setWide] = useState(false);
  // The email, and the width of the pane, that the size on screen was worked out for.
  const sized = useRef<{ safe: string | null; room: number }>({ safe: null, room: 0 });
  const [link, setLink] = useState("");
  const card = useRef<HTMLDivElement>(null);
  // Where the Comment button goes: just under where the reader clicked or stopped selecting.
  const [spot, setSpot] = useState<{ left: number; top: number } | null>(null);
  const ready = safe !== null && checked === safe;

  const look = useCallback(() => {
    if (safe === null) return;
    const el = frame.current;
    const doc = el?.contentDocument;
    if (!el || !doc || !isParsed(doc)) return;
    // Looked at as soon as it has been read, not when its last image arrives: with Show
    // images on, one slow picture would otherwise keep the whole email hidden.
    if (stillArmed(doc)) return setRefused(safe);
    const room = el.parentElement?.clientWidth ?? 0;
    if (sized.current.safe !== safe || sized.current.room !== room) {
      // Sized afresh, from the email's own scale and from a low frame: in a tall one an
      // email reports the frame's height, not its own. The effect below looks again after
      // each change of scale, before anything is painted.
      if (scale !== 1) return setScale(1);
      sized.current = { safe, room };
      shrinks.current = 0;
      growths.current = 0;
      tallest.current = 0;
      el.style.height = "80px";
    }
    const needs = contentWidth(doc);
    if (needs * scale > room + 1 && scale > SMALLEST && shrinks.current < MAX_SHRINKS) {
      if (room / needs < TIGHT && !wide) return setWide(true);
      shrinks.current += 1;
      return setScale(Math.max(SMALLEST, room / needs));
    }
    setChecked(safe);
    const wanted = Math.min(MAX_HEIGHT, Math.max(80, contentHeight(doc)));
    if (wanted > tallest.current && growths.current < MAX_GROWTHS) {
      growths.current += 1;
      tallest.current = wanted;
      // Set here as well: when it is the height it had before, React leaves it alone.
      el.style.height = `${wanted}px`;
      setHeight(wanted);
    }
    // Using the card takes the focus out of the email, which would close the card under a
    // press that has not ended yet. So it stays for as long as the focus is in it.
    const address = focusedAddress(doc);
    if (address || !card.current?.contains(document.activeElement)) setLink(address);
  }, [safe, scale, wide]);
  // `scale` and `wide` are what this answers to; `look` changes with them.
  useLayoutEffect(look, [look]);

  useEffect(() => {
    if (safe === null) return;
    // Scripts are off inside the frame, so a listener added there never fires. The app
    // asks from outside instead, four times a second. The first look does not wait for
    // the timer: the frame itself says when it has loaded (see `onLoad` below).
    const timer = window.setInterval(look, 250);
    return () => window.clearInterval(timer);
  }, [safe, look]);

  // Pressing a button can clear the selection in the email before the click arrives. The
  // passage is read when the press begins, and is what gets commented on.
  const held = useRef("");
  const pick = useCallback(() => {
    const doc = frame.current?.contentDocument;
    try {
      return doc && isParsed(doc) ? pickedText(doc) : "";
    } catch {
      // An email built to break the reading costs its comment, never the app.
      return "";
    }
  }, []);

  // Each quote is one line, so the list can be compared, and kept, as text.
  const quoted = quotes.join("\n");
  // The quotes the shown email was last marked with; null until it has been marked once.
  const marked = useRef<string | null>(null);
  const wasChosen = useRef(false);
  useEffect(() => {
    if (!ready) {
      // A new document (another email, or this one with its images) has no marks yet.
      marked.current = null;
      return;
    }
    const shown = () => {
      const doc = frame.current?.contentDocument;
      return doc && isParsed(doc) ? doc : null;
    };
    // Marked only when the quotes have changed. Marking rebuilds the text it touches, and
    // doing that on every click would take the reader's click, or selection, away with it.
    let pending = marked.current !== quoted;
    const mark = (doc: Document) => {
      pending = false;
      try {
        markQuotes(doc, quoted ? quoted.split("\n") : []);
      } catch {
        // An email built to break the marking costs its highlights, never the app.
        return;
      }
      // Marking rebuilds the text it touches, which leaves the selection stretched over
      // words the reader never chose. When the quotes have changed, a comment was just
      // added or removed and the selection has done its work, so it is let go. Not the
      // first time an email is marked: the reader may already be selecting in it.
      if (marked.current !== null && marked.current !== quoted) clearSelection(doc);
      marked.current = quoted;
    };
    // At once, so a new comment's passage lights up with the press, not a moment later.
    const now = shown();
    if (now && pending) mark(now);
    // Each email has its own selection, and a webview may keep them all. Once the reader
    // has selected in another email, what is still selected here would look chosen and
    // not be, and selecting the same words here again would not count as a change.
    if (now && wasChosen.current && !chosen) clearSelection(now);
    wasChosen.current = chosen;
    // Unknown at first, so the first look always reports, even "nothing selected".
    let picked: string | null = null;
    let placed = "";
    // Asked from outside on a timer, like everything else about a shown email.
    const timer = window.setInterval(() => {
      const doc = shown();
      if (!doc) return;
      if (pending) mark(doc);
      const text = selectedText(doc);
      const at = selectionSpot(doc);
      // A click on a link is a look at where it goes, not a wish to comment on it.
      const here = !!at && (!!text || (at.caret && !focusedAddress(doc)));
      const state = `${text}\n${here}`;
      if (state !== picked) {
        picked = state;
        onSelect?.(text, here, pick);
      }
      const el = frame.current;
      // Above the line the reader is on, over what they have already read, not over what
      // comes next. On the email's first line there is no room above, and the button would
      // be cut off at the email's edge, so there it sits on the line, beside the click.
      const above = !!at && at.top * scale >= BUTTON_HEIGHT;
      const next =
        here && at && el
          ? {
              left: Math.round(el.offsetLeft + Math.max(8, Math.min(at.x * scale + (above ? 6 : 14), el.clientWidth * scale - BUTTON_WIDTH))),
              top: Math.round(el.offsetTop + (above ? at.top * scale - BUTTON_HEIGHT : Math.max(0, ((at.top + at.bottom) * scale - 30) / 2))),
            }
          : null;
      const where = next ? `${next.left},${next.top}` : "";
      if (where !== placed) {
        placed = where;
        setSpot(next);
      }
    }, SELECT_MS);
    return () => {
      window.clearInterval(timer);
      setSpot(null);
    };
  }, [ready, quoted, onSelect, chosen, scale, pick]);

  if (safe === null || refused === safe) {
    return (
      <div data-testid="mail-plain">
        <p className="mail-note">{t("This message could not be shown safely, so here is its text.")}</p>
        <pre className="mail-plain">{text}</pre>
      </div>
    );
  }

  const target = ready && link ? linkTarget(link) : null;
  const closeCard = () => {
    // Letting go of the link is what closes the card, so clicking the same link again
    // shows it again.
    const doc = frame.current?.contentDocument;
    if (doc) releaseFocus(doc);
    setLink("");
  };
  return (
    <div className={"mail-frame-wrap" + (wide ? " wide" : "")}>
      {target && (
        // Focusable, because WebKit gives a pressed button no focus: the card takes it then.
        <div ref={card} tabIndex={-1} className="mail-link-card" role="status" data-testid="mail-link-card">
          <span className="mail-link-label">{t("This link goes to")}</span>
          <span className="mail-link-address" data-testid="mail-link-address">{target.shown}</span>
          {target.write && (
            <button className="btn sm" data-testid="mail-link-write" disabled={!onWrite} onClick={() => onWrite?.(target.write!)}>
              {t("New message")}
            </button>
          )}
          {target.openable && (
            <button
              className="btn sm"
              data-testid="mail-link-open"
              onClick={() => {
                openExternal(target.shown);
                closeCard();
              }}
            >
              {t("Open in browser")}
            </button>
          )}
          <button className="btn sm" onClick={closeCard}>
            {t("Close")}
          </button>
        </div>
      )}
      {!images && REMOTE_IMAGE.test(html) && (
        <button className="btn sm mail-show-images" data-testid="mail-show-images" onClick={() => setImages(true)}>
          {t("Show images")}
        </button>
      )}
      {ready && spot && onComment && (
        <button
          className="btn sm mail-comment-here"
          data-testid="mail-comment-here"
          style={spot}
          onPointerDown={() => (held.current = pick())}
          onPointerLeave={() => (held.current = "")}
          onPointerCancel={() => (held.current = "")}
          onClick={() => {
            // Reached from the keyboard there was no press, so the passage is read now.
            const quote = held.current || pick();
            held.current = "";
            if (quote) onComment(quote);
          }}
        >
          <Icon name="chat" size={13} /> {t("Comment")}
        </button>
      )}
      <iframe
        // A new frame for each document, so a check can never vouch for the wrong one.
        key={safe}
        ref={frame}
        // The frame says when the email has been read, so it is looked at, and shown,
        // then and not a quarter of a second later.
        onLoad={look}
        className="mail-frame"
        data-testid="mail-frame"
        title={t("Message")}
        // These two go together and must never be changed apart. `allow-same-origin` is
        // what lets the app read the frame from outside; it is safe only because, with no
        // `allow-scripts`, nothing inside the frame can run to use it.
        sandbox="allow-same-origin"
        srcDoc={safe}
        // Hidden until it has been looked at from outside, so nothing can be clicked first.
        style={{
          height,
          visibility: ready ? "visible" : "hidden",
          // Laid out as wide as it needs, drawn as wide as the pane. The margin gives back
          // the height that the drawing no longer takes.
          ...(scale !== 1 && {
            width: `${100 / scale}%`, transform: `scale(${scale})`, transformOrigin: "0 0", marginBottom: height * (scale - 1),
          }),
        }}
      />
    </div>
  );
}
