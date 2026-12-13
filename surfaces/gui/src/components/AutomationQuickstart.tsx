import { useEffect, useRef, useState } from "react";
import {
  getConnectors,
  getRecentChannels,
  type Connector,
  type RecentChannel,
} from "../api";
import { ConnectorBadge } from "../connectors/ConnectorIcon";
import { ChannelPicker } from "./SubscriptionsChip";
import { SelectMenu } from "./SelectMenu";
import { ScheduleFields, toCron } from "./RunSettings";
import { resolveConnector } from "../connectors/registry";

// Exported for Onboarding page 2's sign-in button (same states, same look).
export const Spinner = () => (
  <span className="inline-block w-3 h-3 rounded-full border-[1.5px] border-line2 border-t-accent animate-spin" />
);

interface QuickTemplate {
  key: string;
  title: string;
  blurb: string;
  cadence: string; // the card's footer label
  conns: { name: string; why: string }[]; // [] = no connections needed
  needsFolder?: boolean;
  needsRepo?: boolean;
  needsChannel?: boolean;
  needsTopics?: boolean; // free-text topics the instructions are built around
  consent?: boolean; // write recipes carry the §25 consent line; reads carry disclosure
  deliver?: boolean; // Morning brief's deliver-to choice
  day: string;
  time: string;
  instructions: (ctx: { repo: string; channel: string; deliver: "app" | "slack"; topics: string; slackTool: string }) => string;
}

const TEMPLATES: QuickTemplate[] = [
  {
    key: "github",
    title: "GitHub digest",
    blurb: "Merged PRs and commits, posted to your team's Slack.",
    cadence: "Weekly",
    conns: [
      { name: "slack", why: "Where the digest posts" },
      { name: "github", why: "What the digest summarizes" },
    ],
    needsRepo: true,
    needsChannel: true,
    consent: true,
    day: "monday",
    time: "09:00",
    instructions: ({ repo, channel, slackTool }) =>
      `Summarize activity since the last digest in the GitHub repository ${repo || "(the connected repository)"}: ` +
      `merged pull requests, notable commits, and anything needing attention. ` +
      `Post the digest to the Slack channel ${channel} using ${slackTool}.`,
  },
  {
    key: "pipeline",
    title: "Pipeline digest",
    blurb: "Deals that moved — and deals going quiet — posted to Slack.",
    cadence: "Weekly",
    conns: [
      { name: "slack", why: "Where the digest posts" },
      { name: "hubspot", why: "Pipeline and deal activity" },
    ],
    needsChannel: true,
    consent: true,
    day: "monday",
    time: "09:00",
    instructions: ({ channel, slackTool }) =>
      `Review HubSpot activity since the last digest: deals that changed stage, deals going ` +
      `quiet, and deals past their close date. Post a short pipeline digest to the Slack ` +
      `channel ${channel} using ${slackTool}.`,
  },
  {
    key: "brief",
    title: "Morning brief",
    blurb: "Calendar and unread email, summarized before your day starts.",
    cadence: "Daily",
    conns: [
      { name: "google_calendar", why: "Today's meetings and gaps" },
      { name: "gmail", why: "What arrived overnight" },
    ],
    deliver: true,
    day: "daily",
    time: "08:00",
    instructions: ({ deliver }) =>
      `Prepare a short morning brief: today's calendar events and gaps, plus email that ` +
      `arrived since yesterday evening. ` +
      (deliver === "app" ? "Save it as the session deliverable." : "Send it to me as a Slack DM."),
  },
  {
    key: "research",
    title: "Weekly research digest",
    blurb: "New papers and news on your topics, with context from Mimi's knowledge base, as a Word digest.",
    cadence: "Weekly",
    conns: [],
    needsTopics: true,
    deliver: true,
    day: "monday",
    time: "08:00",
    instructions: ({ deliver, topics }) =>
      `Prepare my weekly research digest on: ${topics.trim()}. Search the web for papers, ` +
      `preprints, and news from the last 7 days on each topic — prefer primary sources ` +
      `(journals, arXiv/SSRN, university and lab announcements, reputable outlets). Where a ` +
      `finding touches research methods, use kb_search to add methodological context from ` +
      `Mimi's knowledge base. Write a Word document with these sections: Top papers (title, ` +
      `venue, one-paragraph summary, why it matters), News, Why it matters for my work, ` +
      `Suggested reading. Cite every item with a link. ` +
      (deliver === "app"
        ? "Save it as the session deliverable."
        : "Send it to me as a Slack DM with the document attached."),
  },
  {
    key: "news",
    title: "Morning news briefing",
    blurb: "A 5-bullet tech & world news digest, saved as markdown.",
    cadence: "Daily",
    conns: [],
    day: "daily",
    time: "08:00",
    instructions: () =>
      "Search the web for the most important technology and world news from the last 24 hours " +
      "and write a concise 5-bullet briefing, saved as a markdown file.",
  },
  {
    key: "inboxdigest",
    title: "Inbox digest",
    blurb: "One short digest of your unread email.",
    cadence: "Weekdays",
    conns: [{ name: "gmail", why: "Your unread email" }],
    day: "weekdays",
    time: "09:00",
    instructions: () => "Summarize my unread email into one short digest note.",
  },
  {
    key: "cleanup",
    title: "Folder cleanup",
    blurb: "Organize files by type in a folder you choose.",
    needsFolder: true,
    cadence: "Weekly",
    conns: [],
    day: "friday",
    time: "17:30",
    instructions: () => "Organize the files directly in this folder into subfolders by file type. Leave existing folders alone. Never overwrite or delete files. Skip any name conflicts and report them.",
  },
];

export function AutomationQuickstart({
  busy,
  onCreate,
}: {
  busy: boolean;
  onCreate: (payload: {
    title: string;
    instructions: string;
    workspace?: string;
    cron?: string;
    permissions?: { tool: string; target: string; access: "read" | "write" }[];
  }) => void;
}) {
  const [pickedKey, setPickedKey] = useState<string | null>(null);
  const picked = TEMPLATES.find((t) => t.key === pickedKey) || null;

  const [connectors, setConnectors] = useState<Connector[]>([]);

  const [folder, setFolder] = useState("");
  const [folderError, setFolderError] = useState("");
  const [choosing, setChoosing] = useState(false);
  const [recent, setRecent] = useState<RecentChannel[]>([]);
  const [repo, setRepo] = useState("");
  const [channel, setChannel] = useState("");
  const [day, setDay] = useState("monday");
  const [time, setTime] = useState("09:00");
  const [deliver, setDeliver] = useState<"app" | "slack">("app");
  const [topics, setTopics] = useState("");
  const [consent, setConsent] = useState(true);

  const refresh = () => {
    getConnectors().then(setConnectors).catch(() => {});
  };
  // Connector state drives the card dots, so load once up front; poll only while a template
  // is being configured (connects and the cloud sign-in land out-of-band).
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => {
    refresh();
  }, []);
  useEffect(() => {
    if (!picked) return;
    refresh();
    getRecentChannels().then(setRecent).catch(() => {});
    pollRef.current = setInterval(refresh, 3000);
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickedKey]);

  const connState = (name: string) => connectors.find((c) => c.name === name);
  const allConnected = !picked || picked.conns.every((c) => connState(c.name)?.connected);
  // §25 consent line shows the HUMAN name (owner catch 2026-07-14: it echoed the raw
  // slack:T…/C… target). Names come from a picker pick (remembered per address) or the
  // recent list; a hand-typed raw address stays raw — we never guess.
  const [picked_names, setPickedNames] = useState<Record<string, { name: string; workspace?: string }>>({});
  const pickedInfo = picked_names[channel];
  const channelName = pickedInfo?.name || recent.find((c) => c.channel === channel)?.name;
  const channelLabel = channelName ? `#${channelName}` : channel;
  const channelWorkspace = pickedInfo?.workspace;

  // §30: the configure card scrolls into view on pick — it expands below the fold on
  // three-row grids and otherwise appears "nowhere".
  const cfgRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (pickedKey) cfgRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [pickedKey]);

  const pick = (t: QuickTemplate) => {
    setPickedKey(t.key);
    setDay(t.day);
    setTime(t.time);
    setConsent(true);
    setDeliver("app");
    setChannel("");
    setFolder("");
    setFolderError("");
  };

  const connectorLabel = (name: string) => connState(name)?.title || resolveConnector(name).entry.label;
  const slackDelivery = picked?.deliver && deliver === "slack";
  const browserSlack = connState("slack")?.mode === "browser";
  const canPreapprove = picked?.consent && !browserSlack;
  function missingStep() {
    if (!picked) return "";
    const missing = picked.conns.filter((c) => !connState(c.name)?.connected);
    if (missing.length) return "Connect " + missing.map((c) => connectorLabel(c.name)).join(" and ") + " to continue";
    if (picked.needsFolder && !folder) return "Choose the folder to organize";
    if (picked.needsChannel && !channel) return "Pick a channel to post to first";
    if (picked.needsTopics && !topics.trim()) return "Type the topics to follow first";
    if (slackDelivery && !connState("slack")?.connected) return "Connect Slack or choose In the app";
    if (!time) return "Choose a time";
    return "";
  }
  const gateHint = missingStep();
  const create = () => {
    if (!picked || busy || gateHint || choosing) return;
    onCreate({
      title: picked.title,
      instructions: picked.instructions({
        repo, channel, deliver, topics,
        slackTool: browserSlack ? "slack_send_message" : "send_message",
      }),
      cron: toCron(time, day),
      ...(picked.needsFolder ? { workspace: folder } : {}),
      permissions:
        canPreapprove && consent && channel
          ? [{ tool: "send_message", target: channel, access: "write" }]
          : [],
    });
  };

  const label = "block text-[12px] text-muted mt-3 mb-1";
  const input =
    "w-full px-3 py-2 rounded-lg border border-line bg-panel text-[13.5px] outline-none focus:border-accent";

  return (
    <div className="mb-4">
      <div className="text-[11px] text-faint mb-2.5">
        Start from a template
      </div>
      {/* Equal-height cards (owner ask 2026-07-12): 1fr rows + h-full — <button> grid items
          don't stretch like divs. */}
      <div className="grid auto-rows-fr gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,230px),1fr))]">
        {TEMPLATES.map((t) => (
          <button
            key={t.key}
            data-testid={`qs-template-${t.key}`}
            className={
              "h-full text-left rounded-xl2 border bg-panel p-4 flex flex-col gap-1.5 " +
              (pickedKey === t.key
                ? "border-accent ring-2 ring-accentSoft"
                : "border-line hover:border-lineStrong")
            }
            aria-pressed={picked === t}
            disabled={choosing || busy}
            onClick={() => { if (picked !== t) pick(t); }}
          >
            <span className="text-[13.5px] font-semibold">{t.title}</span>
            <span className="text-[12px] text-muted leading-relaxed flex-1">{t.blurb}</span>
            <span className="flex flex-wrap items-center gap-1.5 mt-1 text-[11px] text-muted">
              {t.conns.map((c) => {
                const cs = connState(c.name);
                const on = !!cs?.connected;
                return (
                  <span
                    key={c.name}
                    className="flex items-center gap-1"
                    title={on ? "Connected" : "Needs connection"}
                  >
                    <span aria-hidden style={on ? undefined : { filter: "grayscale(1)" }}>
                      <ConnectorBadge connector={cs || { logo: c.name }} size={16} />
                    </span>
                    {connectorLabel(c.name)}
                  </span>
                );
              })}
              <span className="text-[11px] text-faint ml-0.5">
                {t.conns.length === 0 ? `No connections needed, ${t.cadence}` : t.cadence}
              </span>
            </span>
          </button>
        ))}
      </div>

      {picked && (
        <div
          ref={cfgRef}
          className="mt-3 rounded-xl2 border border-line bg-panel p-4"
          data-testid="qs-configure"
        >
          {/* §30: the card names its template — without this it starts abruptly after the grid. */}
          <div className="flex items-baseline gap-2 pb-2.5 mb-1 border-b border-line">
            <span className="text-[11px] text-accent font-semibold">
              Set up
            </span>
            <span className="text-[14px] font-semibold">{picked.title}</span>
          </div>
          {picked.conns.map(({ name, why }) => {
            const c = connState(name);
            return (
              <div key={name} className="border-b border-line last:border-b-0">
                <div className="flex flex-wrap items-center gap-3 py-2.5">
                  {c && <ConnectorBadge connector={c} size={26} title={c.title} />}
                  <span className="flex-1 basis-36">
                    <span className="block text-[13.5px] font-medium">{connectorLabel(name)}</span>
                    <span className="block text-[11.5px] text-faint">{why}</span>
                  </span>
                  {c?.connected ? (
                    <span className="text-[12.5px] text-ok">✓ Connected</span>
                  ) : (
                    <span
                      className="text-[12px] text-faint"
                      data-testid={`ob-connect-${name}`}
                    >
                      Connect it from the Connectors page
                    </span>
                  )}
                </div>
              </div>
            );
          })}

          {allConnected && (
            <div className={picked.conns.length ? "bg-paper rounded-xl px-4 py-3.5 mt-3" : ""} data-testid="ob-recipe">
              {picked.needsFolder && (
                <div className="my-3 text-[13px]">
                  <button type="button" className="link" disabled={choosing || busy}
                    onClick={async () => {
                      setChoosing(true);
                      setFolderError("");
                      try {
                        const { chooseFolder } = await import("../tauri");
                        const path = await chooseFolder();
                        if (path) setFolder(path);
                      } catch {
                        setFolderError("Could not open the folder picker. Try again.");
                      } finally {
                        setChoosing(false);
                      }
                    }}>
                    {choosing ? "Choosing…" : folder ? "Change folder…" : "Choose folder…"}
                  </button>
                  {folder && <div className="break-all mt-1" data-no-translate>{folder}</div>}
                  {folderError && <p role="alert">{folderError}</p>}
                  <p className="text-muted mt-1">Each run can move files into subfolders here. Existing folders and files with matching names stay in place.</p>
                </div>
              )}
              {picked.needsRepo && (
                <>
                  <label htmlFor="digest-repo" className={label}>Repository</label>
                  <input
                    className={input}
                    placeholder="owner/repo"
                    value={repo}
                    onChange={(e) => setRepo(e.target.value)}
                    id="digest-repo" data-testid="ob-repo"
                  />
                </>
              )}
              {picked.needsTopics && (
                <>
                  <label htmlFor="digest-topics" className={label}>Topics to follow</label>
                  <input
                    className={input}
                    placeholder="e.g. AI in consumer research; qualitative methods"
                    value={topics}
                    onChange={(e) => setTopics(e.target.value)}
                    id="digest-topics" data-testid="ob-topics"
                  />
                </>
              )}
              {picked.needsChannel && (
                <>
                  <label className={label}>Post to channel</label>
                  <div data-testid="ob-channel">
                    {browserSlack ? (
                      <input className={input} placeholder="#general" value={channel} onChange={(e) => setChannel(e.target.value)} />
                    ) : <ChannelPicker
                      value={channel}
                      onChange={setChannel}
                      recent={recent}
                      onPickName={(address, name, workspace) =>
                        setPickedNames((m) => ({ ...m, [address]: { name, workspace } }))
                      }
                    />}
                  </div>
                  <p className="text-[11px] text-warnInk mt-1">
                    {browserSlack
                      ? "Choose a channel you belong to. MimiWork posts as you."
                      : "The bot must be a member of the channel — invite @MimiWork in Slack if it isn't."}
                  </p>
                </>
              )}
              <div className="tmpl-sched mt-3">
                <ScheduleFields time={time} freq={day} onTime={setTime} onFreq={setDay} />
              </div>
              {picked.deliver && (
                <>
                  <label className={label}>Deliver to</label>
                  <SelectMenu
                    ariaLabel="Deliver to"
                    value={deliver}
                    options={[
                      { value: "app", label: "In the app" },
                      { value: "slack", label: "Slack direct message" },
                    ]}
                    onChange={(v) => setDeliver(v as "app" | "slack")}
                  />
                </>
              )}
              {canPreapprove ? (
                <label className="flex items-start gap-2.5 mt-3.5 text-[12.5px] text-muted select-none">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={consent}
                    onChange={(e) => setConsent(e.target.checked)}
                    data-testid="ob-consent"
                  />
                  <span>
                    Allow this automation to post its digest to{" "}
                    <b className="text-ink" title={channel || undefined}>
                      {channelLabel || "the channel"}
                      {channelWorkspace ? ` (${channelWorkspace})` : ""}
                    </b>{" "}
                    without asking each time. Anything else still asks first.
                  </span>
                </label>
              ) : slackDelivery || (browserSlack && picked.consent) ? (
                <p className="text-[12.5px] text-muted mt-3">MimiWork will ask before sending each message in Slack.</p>
              ) : picked.conns.length > 0 ? (
                <p className="text-[12.5px] text-muted mt-3">
                  This automation only <b className="text-ink">reads</b> on schedule — reading
                  never needs approval.
                </p>
              ) : null}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3 mt-4">
            <button
              className="text-[12.5px] text-faint hover:text-muted"
              disabled={busy || choosing}
              onClick={() => setPickedKey(null)}
            >
              Cancel
            </button>
            {/* A silently-disabled primary reads as a bug — always name the missing piece. */}
            {gateHint && (
              <span className="ml-auto text-[11.5px] text-faint" data-testid="ob-create-hint">
                {gateHint}
              </span>
            )}
            <button
              className={
                (gateHint ? "" : "ml-auto ") +
                "px-5 py-2 rounded-full bg-ink text-panel text-[13px] disabled:opacity-40"
              }
              disabled={busy || choosing || !!gateHint}
              onClick={create}
              data-testid="ob-create"
            >
              {busy ? "Creating…" : "Create automation"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
