/** The frame a Mimi-written app runs in, and the bridge it talks through.
 *
 * The app is code that runs on the user's behalf. It may use the web (https fetches,
 * audio/image URLs, CDN libraries) but never this machine: the frame is not same-origin,
 * so it cannot read the launch token, and its CSP allows no plain-http fetch, so it
 * cannot reach the sidecar. The only way to the user's side is `window.Mimi`, injected here, whose
 * calls arrive as postMessage and are answered one by one after validation. The same
 * file runs unchanged wherever a host page supplies this bridge — which is what keeps
 * hosting on QualiTaTi possible later without touching the apps themselves.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { askApp, getAppState, saveAppFile, setAppState } from "../api";
import { useT } from "../i18n";
import { openExternal } from "../tauri";
import { InlineNotice } from "./InlineNotice";

/** One model call the app made, for the creator's log (Coze shows each call in its
 *  preview; "why did it answer that" is otherwise unanswerable). */
export interface AskEntry {
  ts: number;
  prompt: string;
  system: string;
  reply?: string;
  error?: string;
  ms: number;
}

// The web is open (streams, public APIs, CDN libraries — owner ask 2026-09-15: a radio
// app could not play). What stays shut is this machine: no same-origin, and no plain
// http: fetch, so the local sidecar (http://127.0.0.1) is out of reach.
const CSP =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' data: https:; " +
  "style-src 'unsafe-inline' https:; img-src data: blob: https: http:; " +
  "media-src data: blob: https: http:; font-src data: https:; " +
  "connect-src https: wss:; form-action 'none'";

/** Something went wrong inside the app that the app itself did not show: a script error, or a
 *  question that failed with nobody listening. Until 2026-12-24 it went nowhere, and all the
 *  user saw was a button that did nothing. */
interface AppFault {
  text: string;
  /** The line of the app's own code it happened on, for the request to Mimi. */
  code: string;
  /** False when the app is fine and what it asked for failed (no credits, no connection). */
  fixable: boolean;
}

/** What Mimi is sent to change an app: the request, and the file as it is now. */
export const changeRequest = (app: { id: string; title: string }, html: string, request: string) =>
  `Change the app ${app.title} (id ${app.id}): ${request}\n\nHere is its current index.html. Make exactly that change, keep the rest, and save it with update_app:\n\n\`\`\`html\n${html}\n\`\`\``;

const KINDS = new Set(["ask", "state.get", "state.set", "file.save", "link.open"]);
const MAX_PROMPT = 32 * 1024;

/** What the app sees. Kept tiny and dependency-free on purpose: it is source text that
 *  ships inside every app's frame. */
export function bridgeScript(app: { id: string; title: string }): string {
  return `<script>(function(){var seq=0,pend={},onSug=null,told={},n=0;
function tell(text,line,ok){text=String(text||"").replace(/^Uncaught /,"").slice(0,400);if(/^Script error/.test(text)){if(n)return;text="A script failed without saying why.";}if(!text||told[text]||n>4)return;told[text]=1;n++;parent.postMessage({mimi:1,kind:"fault",text:text,line:line||0,ok:!!ok},"*");}
window.addEventListener("error",function(e){var t=e.target;if(t&&t!==window){if(t.tagName==="SCRIPT"&&t.src)tell("Could not load "+t.src);return;}
if(!/^ResizeObserver loop/.test(e.message||""))tell(e.message,/^data:/.test(e.filename||"")?e.lineno:0);},true);
window.addEventListener("unhandledrejection",function(e){var r=e.reason;tell(r&&r.message||r,0,r&&r.mimi);});
window.addEventListener("message",function(e){var d=e.data;if(!d||d.mimi!==1)return;
if(d.kind==="suggestion"){if(onSug)try{onSug(String(d.text||""));}catch(err){}return;}
if(!pend[d.id])return;var p=pend[d.id];delete pend[d.id];if(d.error){var er=new Error(d.error);er.mimi=1;p.reject(er);}else p.resolve(d.result);});
function call(kind,payload){return new Promise(function(res,rej){var id=++seq;pend[id]={resolve:res,reject:rej};parent.postMessage({mimi:1,id:id,kind:kind,payload:payload},"*");});}
window.Mimi={app:${JSON.stringify({ id: app.id, title: app.title })},
ask:function(prompt,o){o=o||{};return call("ask",{prompt:String(prompt),system:o.system?String(o.system):""}).then(function(t){if(!o.json)return t;return JSON.parse(String(t).replace(/^\\s*\`\`\`(?:json)?\\s*|\\s*\`\`\`\\s*$/g,""));});},
state:{get:function(){return call("state.get",{});},set:function(v){return call("state.set",{value:v});}},
saveFile:function(name,text){return call("file.save",{name:String(name),text:String(text)});},
openLink:function(url){return call("link.open",{url:String(url)});},
onSuggestion:function(fn){onSug=typeof fn==="function"?fn:null;}};})();</script>`;
}

/** WebKit, the engine on a Mac, says only "Script error." about an inline script in a frame like
 *  this one. The same script as a data: URL keeps its message and its line (measured
 *  2026-12-24), so that is how an app's own scripts run. The blank lines in front keep the line
 *  numbers of the file. */
function traceable(html: string): string {
  return html.replace(/<script>([\s\S]*?)<\/script>/gi, (all, code: string, at: number) => {
    try {
      const padded = "\n".repeat(html.slice(0, at).split("\n").length - 1) + code;
      return `<script src="data:text/javascript;charset=utf-8,${encodeURIComponent(padded)}"></script>`;
    } catch {
      return all; // half an emoji cannot be encoded: this script runs as it was
    }
  });
}

export function frameDocument(app: { id: string; title: string }, source: string): string {
  const html = traceable(source);
  const head = `<meta http-equiv="Content-Security-Policy" content="${CSP}">` + bridgeScript(app);
  const m = /<head[^>]*>/i.exec(html);
  if (m) return html.slice(0, m.index + m[0].length) + head + html.slice(m.index + m[0].length);
  return head + html;
}

export function AppFrame({
  app,
  html,
  onAsk,
  onFix,
  suggestion,
}: {
  app: { id: string; title: string };
  html: string;
  /** Every model call the app makes, as it completes — feeds the creator's log. */
  onAsk?: (entry: AskEntry) => void;
  /** Sends Mimi a request to repair the app: what the chat shows, and the whole request. */
  onFix: (display: string, request: string) => void;
  /** A chip the user clicked: delivered into the page (Mimi.onSuggestion). The nonce
   *  lets the same text be sent twice. */
  suggestion?: { text: string; nonce: number } | null;
}) {
  const t = useT();
  const ref = useRef<HTMLIFrameElement | null>(null);
  const [fault, setFault] = useState<AppFault | null>(null);
  // Changing the iframe document wipes unsaved inputs. Its visible title can
  // change independently of the name it opened with.
  const [initialTitle] = useState(app.title);
  const doc = useMemo(() => frameDocument({ id: app.id, title: initialTitle }, html), [app.id, initialTitle, html]);

  useEffect(() => setFault(null), [doc]);

  useEffect(() => {
    if (!suggestion) return;
    ref.current?.contentWindow?.postMessage({ mimi: 1, kind: "suggestion", text: suggestion.text }, "*");
  }, [suggestion]);

  useEffect(() => {
    const onMessage = async (e: MessageEvent) => {
      const win = ref.current?.contentWindow;
      if (!win || e.source !== win) return;
      const d = e.data;
      if (d?.mimi === 1 && d.kind === "fault") {
        const code = Number.isInteger(d.line) && d.line > 0 ? html.split("\n")[d.line - 1]?.trim().slice(0, 300) : "";
        return setFault({ text: String(d.text).slice(0, 400), code: code || "", fixable: !d.ok });
      }
      if (!d || d.mimi !== 1 || typeof d.id !== "number" || !KINDS.has(d.kind)) return;
      const reply = (body: { result?: unknown; error?: string }) =>
        win.postMessage({ mimi: 1, id: d.id, ...body }, "*");
      const payload = d.payload && typeof d.payload === "object" ? d.payload : {};
      try {
        if (d.kind === "ask") {
          const prompt = String(payload.prompt ?? "");
          if (!prompt.trim()) return reply({ error: "empty prompt" });
          if (prompt.length > MAX_PROMPT) return reply({ error: "the prompt is too long (32 KB max)" });
          const system = String(payload.system ?? "");
          const started = Date.now();
          const r = await askApp(app.id, prompt, system);
          onAsk?.({
            ts: started,
            prompt,
            system,
            reply: r.ok ? r.text ?? "" : undefined,
            error: r.ok ? undefined : r.error || "Mimi could not answer",
            ms: Date.now() - started,
          });
          return reply(r.ok ? { result: r.text ?? "" } : { error: r.error || "Mimi could not answer" });
        }
        if (d.kind === "file.save") {
          // The sandbox (and WKWebView) drop <a download>, so the sidecar writes the file.
          const r = await saveAppFile(app.id, String(payload.name ?? ""), String(payload.text ?? ""));
          return reply(r.ok ? { result: r.path } : { error: r.error || "could not save the file" });
        }
        if (d.kind === "link.open") {
          // The frame cannot open tabs; a web link (e.g. "add to Google Calendar") opens
          // in the user's browser. http(s) only — never file:, javascript: or app schemes.
          const url = String(payload.url ?? "");
          if (!/^https?:\/\//i.test(url)) return reply({ error: "only http(s) links can be opened" });
          openExternal(url);
          return reply({ result: null });
        }
        if (d.kind === "state.get") return reply({ result: await getAppState(app.id) });
        const value = payload.value;
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          return reply({ error: "state must be an object" });
        }
        const r = await setAppState(app.id, value as Record<string, unknown>);
        return reply(r.ok ? { result: null } : { error: r.error || "could not save" });
      } catch (err) {
        return reply({ error: (err as Error)?.message || "bridge error" });
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app.id, doc]);

  const fix = ({ text, code }: AppFault) => onFix(`Fix ${app.title}: ${text}`, changeRequest(app, html,
    `it stops with this error: ${text}${code ? `\nThe error is on this line: ${code}` : ""}\nFind the cause and fix it.`));

  return (
    <div className="app-running">
      {fault && <div data-testid="app-fault">
        <InlineNotice text={`${t(fault.fixable ? "This app ran into a problem:" : "Mimi could not answer this app:")} ${fault.text}`} onDismiss={() => setFault(null)}>
          {fault.fixable && <button className="btn sm" onClick={() => fix(fault)}>{t("Ask Mimi to fix it")}</button>}
        </InlineNotice>
      </div>}
      <iframe
        ref={ref}
        className="app-frame"
        title={app.title}
        sandbox="allow-scripts allow-forms allow-modals allow-downloads"
        srcDoc={doc}
        data-testid="app-frame"
      />
    </div>
  );
}

/** The creator's log of the app's model calls, newest first, folded by default. */
export function AskLog({ entries }: { entries: AskEntry[] }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="ask-log" data-testid="ask-log">
      <button type="button" className="ask-log-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span>{open ? "▾" : "▸"}</span>
        <span>
          Model calls{entries.length ? ` (${entries.length})` : ""}
        </span>
        <span className="dim">what the app asked Mimi, and what came back</span>
      </button>
      {open && (
        <div className="ask-log-body">
          {entries.length === 0 && <div className="dim">None yet — use the app and its questions appear here.</div>}
          {[...entries].reverse().map((e) => (
            <div className="ask-entry" key={e.ts}>
              <div className="ask-entry-meta">
                {new Date(e.ts).toLocaleTimeString()} · {(e.ms / 1000).toFixed(1)} s{e.error ? " · failed" : ""}
              </div>
              {e.system && <pre className="ask-entry-text ask-entry-system">{e.system}</pre>}
              <pre className="ask-entry-text">{e.prompt}</pre>
              <pre className={"ask-entry-text ask-entry-reply" + (e.error ? " ask-entry-error" : "")}>{e.error ?? e.reply}</pre>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
