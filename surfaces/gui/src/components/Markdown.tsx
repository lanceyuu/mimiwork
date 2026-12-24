import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./Icon";
import { Mermaid } from "./Mermaid";
import { showInFolderLabel } from "../tauri";
import { useT } from "../i18n";

// §34 (UX-016): the agent ends a deliverable turn with plain markdown —
// [Title](artifact:relative/path) — and the renderer turns it into a chip that opens the
// artifact viewer in place. Plumbing is a window event (the viewer lives in RightRail;
// this component renders deep inside the transcript): RightRail resolves the path against
// the session's artifact list, App un-hides the rail.
export const OPEN_ARTIFACT_EVENT = "ocw-open-artifact";
// Right-click on a produced file (owner ask 2026-08-31). The chip is rendered deep in the
// transcript and has no session id, so — like OPEN_ARTIFACT_EVENT above — it asks by event
// and RightRail, which knows the session, does the work.
export const REVEAL_ARTIFACT_EVENT = "ocw-reveal-artifact";

// Markdown URLs are percent-encoded on the way through the parser, so a real path — and
// a knowledge worker's paths are full of spaces — arrives as
// "Online%20marketing%20course/Debrief%20Module%202.docx" and the file lookup fails on a
// name nothing on disk has (owner report 2026-08-24). decodeURI, not decodeURIComponent:
// it leaves a lone "%" in a filename alone instead of throwing, and the catch covers the
// malformed rest.
function decodePath(raw: string): string {
  try {
    return decodeURI(raw);
  } catch {
    return raw;
  }
}

function ArtifactChip({ path: raw, title }: { path: string; title: string }) {
  const t = useT();
  const path = decodePath(raw);
  const file = path.split("/").pop() || path;
  // Right-click offers the two things you actually want from a file the app just made:
  // open it in whatever program owns it, or show it where it lives. Left-click keeps its
  // meaning (the in-app preview), so the menu adds without taking anything away.
  const [menu, setMenu] = useState<{ x: number; y: number; opener: Event } | null>(null);
  // Stable, because the menu's listeners depend on it: a fresh closure every render had
  // the menu tear them down and put them back on each re-render of the transcript.
  const closeMenu = useCallback(() => setMenu(null), []);
  const reveal = (mode: "open" | "reveal") => {
    setMenu(null);
    window.dispatchEvent(
      new CustomEvent(REVEAL_ARTIFACT_EVENT, { detail: { path, mode } }),
    );
  };
  return (
    <>
    <button
      className="art-chip"
      data-testid="artifact-chip"
      title={path}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setMenu({ x: e.clientX, y: e.clientY, opener: e.nativeEvent });
      }}
      onClick={() =>
        window.dispatchEvent(new CustomEvent(OPEN_ARTIFACT_EVENT, { detail: { path } }))
      }
    >
      <span className="art-chip-ico">
        <Icon name="file" size={14} />
      </span>
      <span className="art-chip-meta">
        <b>{title || file}</b>
        {title && title !== file && <span>{file}</span>}
      </span>
      <span className="art-chip-open">{t("Open")} ›</span>
    </button>
    {menu && (
      <ArtifactMenu
        x={menu.x}
        y={menu.y}
        opener={menu.opener}
        onPick={reveal}
        onClose={closeMenu}
      />
    )}
    </>
  );
}

/** The chip's right-click menu. Positioned at the cursor and closed by anything else —
 *  a menu that outlives its click is a menu in the way. */
function ArtifactMenu({
  x,
  y,
  opener,
  onPick,
  onClose,
}: {
  x: number;
  y: number;
  opener: Event;
  onPick: (mode: "open" | "reveal") => void;
  onClose: () => void;
}) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Ignore presses INSIDE the menu. mousedown precedes click, so a blanket handler
    // unmounted the menu before its own button could be clicked — the item then did
    // nothing at all. Invisible to a unit test firing click() alone; a real browser
    // shows it immediately.
    // The contextmenu that opened this may still be unwinding when these listeners go on,
    // and catching it would close the menu at once. Skip that one event by identity
    // rather than arming a frame late: a late arm drops any click or Escape that lands
    // before the next frame, and on a busy transcript that frame can be slow to come.
    const away = (e: Event) => {
      if (e === opener || ref.current?.contains(e.target as Node)) return;
      onClose();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("mousedown", away, true);
    window.addEventListener("contextmenu", away, true);
    window.addEventListener("scroll", away, true);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("mousedown", away, true);
      window.removeEventListener("contextmenu", away, true);
      window.removeEventListener("scroll", away, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [opener, onClose]);

  const MENU_W = 190;
  const MENU_H = 76;
  const left = Math.min(x, Math.max(8, window.innerWidth - MENU_W - 8));
  const top = Math.min(y, Math.max(8, window.innerHeight - MENU_H - 8));

  return createPortal(
    <div
      ref={ref}
      className="fixed z-[70] w-[190px] py-1 rounded-xl2 border border-line bg-panel shadow-xl"
      style={{ left, top }}
      role="menu"
      data-testid="artifact-menu"
    >
      <button
        className="w-full flex items-center gap-2 px-2.5 py-1.5 text-[12.5px] text-left text-ink hover:bg-paper"
        role="menuitem"
        data-testid="artifact-menu-open"
        onClick={() => onPick("open")}
      >
        <Icon name="file" size={13} className="shrink-0 text-faint" />
        {t("Open file")}
      </button>
      <button
        className="w-full flex items-center gap-2 px-2.5 py-1.5 text-[12.5px] text-left text-ink hover:bg-paper"
        role="menuitem"
        data-testid="artifact-menu-reveal"
        onClick={() => onPick("reveal")}
      >
        <Icon name="folder" size={13} className="shrink-0 text-faint" />
        {t(showInFolderLabel())}
      </button>
    </div>,
    document.body,
  );
}

// Assistant messages rendered as GitHub-flavored markdown (headings, lists, tables, code,
// links). Links open externally — never navigate the app shell — except artifact: links,
// which open the session's artifact viewer.
/** Does this link point at a file the session produced?
 *
 *  `artifact:` is the form the instructions ask for, but models write the obvious thing —
 *  `[Wix API Guide](Wix_API_Guide.md)` — and those arrived as ordinary web links: they
 *  opened nothing on click and offered no right-click menu, because the chip was the only
 *  thing that had one (owner-hit 2026-08-31). A relative path in an assistant message is a
 *  produced file; treat it as one rather than insisting the model phrase it our way.
 *
 *  Deliberately NOT files: anything with a scheme the web owns (http, https, mailto),
 *  in-page anchors, and protocol-relative URLs.
 */
function filePath(href: string | undefined): string | null {
  const raw = (href || "").trim();
  if (!raw || agentSystemId(raw) || appId(raw)) return null;
  if (raw.startsWith("artifact:")) return raw.slice("artifact:".length);
  if (raw.startsWith("file://")) return raw.slice("file://".length);
  if (raw.startsWith("#") || raw.startsWith("//")) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return null; // any other scheme: leave it alone
  return raw;
}

/** Does this link point at an agent system, and which one?
 *
 *  `agent:<id>` is the form the agent tools hand Mimi. Before they handed her one she made
 *  one up, `mimiwork://agents/sys-c6a426eb`, which went through as a web link to nowhere:
 *  "when i click on the link to agent, it does not redirected to a agent" (owner-hit
 *  2026-11-19). So, as with files above, what a model plausibly writes is taken as meant.
 *  A relative `agents/…` path counts only when it ends in a system id, since a folder may
 *  be called agents.
 */
export function agentSystemId(href: string | undefined): string | null {
  const raw = (href || "").trim();
  const named = /^(?:agent:(?:\/\/)?|mimiwork:(?:\/\/)?agents?\/)([A-Za-z0-9][\w-]*)\/?$/i.exec(raw);
  if (named) return named[1];
  const path = /^\.?\/?agents\/(sys-[\w-]+)\/?$/i.exec(raw);
  return path ? path[1] : null;
}

export const OPEN_AGENT_SYSTEM_EVENT = "coworker:open-agent-system";

/** The same for an app Mimi built: `app:app-1a2b3c4d`, or what a model makes of that. */
export function appId(href: string | undefined): string | null {
  return /^(?:app:(?:\/\/)?|mimiwork:(?:\/\/)?apps?\/|\.?\/?apps\/)(app-[0-9a-f]{8})\/?$/i.exec((href || "").trim())?.[1] ?? null;
}

export const OPEN_APP_EVENT = "coworker:open-app";

// Built once, not per render: React tells components apart by identity, so renderers made
// inside Markdown() were new components on every render, and each re-render of the
// transcript (every clock tick, every poll) tore down and rebuilt every diagram and chip
// beneath them. The diagram's SVG cache hid it; its zoom did not survive (owner report
// 2026-09-30), and an open chip menu would not have either.
const COMPONENTS = {
  // A ```mermaid fence becomes a drawn diagram instead of a code block.
  pre: ({ node, children, ...props }: any) => {
    const code: any = (node as any)?.children?.[0];
    const cls: string[] = code?.properties?.className || [];
    const text = code?.children?.[0]?.value;
    if (cls.includes("language-mermaid") && typeof text === "string") return <Mermaid chart={text} />;
    return <pre {...props}>{children}</pre>;
  },
  a: ({ node: _n, href, children, ...props }: any) => {
    const app = appId(href);
    const id = app || agentSystemId(href);
    if (id) {
      return (
        <a
          href={app ? "#apps" : "#agents"}
          data-testid={app ? "app-link" : "agent-link"}
          onClick={(event) => {
            event.preventDefault();
            window.dispatchEvent(new CustomEvent(app ? OPEN_APP_EVENT : OPEN_AGENT_SYSTEM_EVENT, { detail: { id } }));
          }}
        >
          {children}
        </a>
      );
    }
    const path = filePath(href);
    if (path) {
      const title = Array.isArray(children) ? children.join("") : String(children ?? "");
      return <ArtifactChip path={path} title={title} />;
    }
    return (
      <a href={href} {...props} target="_blank" rel="noreferrer">
        {children}
      </a>
    );
  },
};
// artifact: and bare relative paths are ours — keep them through the sanitizer, which
// would otherwise drop what it does not recognise as a web URL.
const urlTransform = (url: string) => (filePath(url) || agentSystemId(url) || appId(url) ? url : defaultUrlTransform(url));

export function Markdown({ text }: { text: string }) {
  return (
    <div className="md" data-no-translate>
      <ReactMarkdown remarkPlugins={[remarkGfm]} urlTransform={urlTransform} components={COMPONENTS}>
        {text}
      </ReactMarkdown>
    </div>
  );
}
