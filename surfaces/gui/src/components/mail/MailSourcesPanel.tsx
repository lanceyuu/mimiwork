import { useState } from "react";
import type { DriveFile, SourceList } from "../../api";
import { useT } from "../../i18n";
import { openExternal } from "../../tauri";
import { useMailbox } from "./mailbox";

type Reference = { title: string; url: string; text: string };
export type MailSources = { file?: DriveFile; drive?: Reference; slack?: Reference[]; context?: string };

export function MailSourcesPanel({ value, onChange, disabled, attachmentOnly = false }: {
  value: MailSources; onChange: (sources: MailSources) => void; disabled: boolean;
  attachmentOnly?: boolean;
}) {
  const t = useT();
  const { account, client } = useMailbox();
  const [accounts, setAccounts] = useState<SourceList>();
  const [drive, setDrive] = useState("");
  const [folders, setFolders] = useState<{id: string; name: string}[]>([]);
  const [files, setFiles] = useState<SourceList["files"]>();
  const [channels, setChannels] = useState<SourceList>();
  const [channel, setChannel] = useState("");
  const [messages, setMessages] = useState<SourceList["messages"]>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [term, setTerm] = useState("");
  const [filter, setFilter] = useState("");

  async function load(params: Record<string, unknown>, onResult: (result: SourceList) => void) {
    setLoading(true);
    setError("");
    try {
      const result = await client.mailSources(params);
      if (result.ok) onResult(result);
      else setError(result.error || "Could not read the selected source.");
    } catch { setError("Could not reach MimiWork. Try again."); }
    finally { setLoading(false); }
  }

  function change(patch: Partial<MailSources>) {
    const next = { ...value, ...patch };
    const refs = [...(next.drive ? [next.drive] : []), ...(next.slack ?? [])];
    // Links stay in the private preview. Only selected evidence goes to the writer.
    next.context = refs.map((r) => r.title + "\n" + r.text).join("\n\n")
      .replace(/(?:https?:\/\/|www\.)[^\s<>]+/gi, "[link omitted]");
    onChange(next);
  }
  function browse(path = folders, query = term) {
    void load({ action: "files", drive, folder: path[path.length - 1]?.id, query }, (r) => {
      setFiles(r.files ?? []); setFolders(path); setTerm(query);
    });
  }
  const selected = value.slack ?? [];
  const locked = loading || disabled;
  const refs = [...(value.drive ? [value.drive] : []), ...selected];
  return (
    <details className="mail-sources" onToggle={(e) => {
      if (e.currentTarget.open && !accounts && !loading) void load({action: "connections"}, (r) => {
        setAccounts(r);
        setDrive(r.drives?.find((id) => id.toLowerCase() === account?.toLowerCase()) ?? r.drives?.[0] ?? "");
      });
    }}>
      <summary>{t(attachmentOnly ? "Choose a Drive attachment" : "Use Slack or Drive")}{refs.length ? ` (${refs.length})` : ""}</summary>
      {!attachmentOnly && <p>{t("Selected excerpts go to the writing model. Links stay here. Attach a file separately in the draft.")}</p>}
      {refs.map((ref) => <div key={ref.url} className="mail-source-preview">
        <button className="mail-inline-link" type="button" data-no-translate onClick={() => openExternal(ref.url)}>{ref.title}</button>
        {ref === value.drive && <div data-no-translate>{value.file?.account}</div>}
        <p data-no-translate>{ref.text}</p>
        <button type="button" className="mail-inline-link" disabled={locked} onClick={() => change(ref === value.drive
          ? { file: undefined, drive: undefined } : { slack: selected.filter((item) => item !== ref) })}>{t("Remove source")}</button>
      </div>)}
      {accounts && !drive && (attachmentOnly || !accounts.slack) &&
        <p>{t(attachmentOnly ? "Connect Google Drive in Connectors first." : "Connect Slack or Google Drive in Connectors first.")}</p>}
      {drive && <fieldset disabled={locked}>
        <legend>Google Drive</legend>
        <select className="tmpl-input" aria-label={t("Drive account")} value={drive} onChange={(e) => {
          setDrive(e.target.value); setFolders([]); setFiles(undefined); setTerm("");
          change({ file: undefined, drive: undefined });
        }}>{accounts?.drives?.map((a) => <option key={a}>{a}</option>)}</select>
        {folders.length > 0 && <button className="mail-inline-link" onClick={() => browse(folders.slice(0,-1), "")}>{t("Back")}, {folders[folders.length - 1]?.name}</button>}
        <form onSubmit={(e) => {e.preventDefault(); browse();}}>
          <input className="tmpl-input" aria-label={t("Find a file or folder")} placeholder={t(folders.length ? "Search this folder" : "Find a file or folder")} value={term} onChange={(e) => setTerm(e.target.value)} />
          <button type="submit" className="btn sm">{t(term ? "Find" : "Browse")}</button>
        </form>
        {files && <div className="mail-source-results">
          {!files.length && <p>{t("No files found.")}</p>}
          {files.map(({folder, ...file}) => <button data-no-translate key={file.id} type="button" onClick={() => {
            if (folder) return browse([...folders, file], "");
            if (attachmentOnly) return change({ file });
            void load({ action: "excerpt", file }, (r) => change({file, drive: {
              url: `https://drive.google.com/open?id=${encodeURIComponent(file.id)}`,
              title: file.name + ", " + new Date(file.modified).toLocaleDateString(),
              text: r.excerpt || "Only the file name is available. Do not infer the contents.",
            }}));
          }}>{folder ? "Folder, " : ""}{file.name}<small>{new Date(file.modified).toLocaleString()}</small></button>)}
        </div>}
      </fieldset>}
      {!attachmentOnly && accounts?.slack && <fieldset disabled={locked}>
        <legend>Slack</legend>
        <form onSubmit={(e) => {e.preventDefault(); void load({action:"channels", query:filter}, (r) => {
          setChannels(r); setChannel(""); setMessages(undefined);
        });}}>
          <input className="tmpl-input" aria-label={t("Find a channel")} placeholder={t("Find a channel")} value={filter} onChange={(e) => setFilter(e.target.value)} />
          <button className="btn sm" type="submit">{t("Find")}</button>
        </form>
        {channels && <select className="tmpl-input" aria-label={t("Slack channel")} value={channel} onChange={(e) => {
          const id = e.target.value;
          setChannel(id); setMessages(undefined);
          if (id) void load({ action: "history", team: channels.team, channel: id }, (r) => setMessages(r.messages ?? []));
        }}>
          <option value="">{t(channels.channels?.length ? "Choose a channel" : "No channels found")}</option>
          {channels.channels?.map((c) => <option data-no-translate key={c.id} value={c.id}>#{c.name}</option>)}
        </select>}
        {messages && <div className="mail-source-results">
          {!messages.length && <p>{t("No recent messages.")}</p>}
          {messages.map((message) => {
            const url = `https://slack.com/app_redirect?channel=${encodeURIComponent(channel)}&team=${encodeURIComponent(channels?.team ?? "")}&message_ts=${message.ts}`;
            const checked = selected.some((s) => s.url === url);
            return <label key={url} data-no-translate>
              <input type="checkbox" checked={checked} disabled={!checked && selected.length >= 10}
                onChange={() => change({slack: checked ? selected.filter((s) => s.url !== url) : [...selected, {
                  title: "#" + channels?.channels?.find((c) => c.id === channel)?.name + ", " + new Date(message.date).toLocaleString(),
                  url, text: message.text,
                }]})} />
              {message.text}<small>{new Date(message.date).toLocaleString()}</small>
            </label>;
          })}
        </div>}
      </fieldset>}
      {loading && <p role="status">{t("Reading…")}</p>}
      {error && <p className="mail-error" role="alert">{t(error)}</p>}
    </details>
  );
}
