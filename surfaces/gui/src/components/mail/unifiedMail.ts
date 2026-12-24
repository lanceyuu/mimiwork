import * as api from "../../api";
import type { MailDraft, MailStatus, MailThreadRow } from "../../api";
import type { MailRow } from "./MailList";
import type { Opened } from "./MailReader";
import type { MailClient } from "./mailbox";
import { fileNames } from "./mailWork";

export interface MailboxSummary {
  account: string;
  client: MailClient;
  status: MailStatus;
  inbox: MailThreadRow[];
  sent: MailThreadRow[];
  drafts: MailDraft[];
}

export type UnifiedTab = "all" | "attention" | "review" | "waiting";
export type Selection = { id: string; account: string; opened: Opened };
export type UnifiedRow = MailRow & Selection;

// IMAP UIDs, thread keys and even draft IDs can coincide across mailboxes.
// Never pass a combined ID to an account API, or resolve it through the default.
export function selection(account: string, opened: Opened): Selection {
  // `asked` says how a draft was opened, not which one it is: its row in the list has none.
  return { account, opened, id: JSON.stringify([account, { ...opened, asked: undefined }]) };
}

export async function collectMail(previous: MailboxSummary[], refresh = false) {
  const primary = await api.getMailStatus();
  const accounts = primary.accounts ?? [];
  const failures: string[] = [];
  const mailboxes = await Promise.all(accounts.map(async (account) => {
    const old = previous.find((item) => item.account === account);
    const client = old?.client ?? api.mailFor(account);
    try {
      const status = primary.account_id === account ? primary : await client.getMailStatus();
      // The status route alone can redirect to a different mailbox on disconnect.
      if (!status.connected || status.account_id !== account) return;
      const sameThreads = !refresh && old && old.status.revision === status.revision &&
        old.status.has_sent === status.has_sent && old.status.sorting === status.sorting;
      const sameDrafts = !refresh && old && status.draft_revision != null &&
        status.draft_revision === old.status.draft_revision;
      const [inbox, sent, drafts] = await Promise.all([
        sameThreads ? old.inbox : client.getMailThreads(),
        status.has_sent === false ? [] : sameThreads ? old.sent : client.getMailThreads("sent"),
        sameDrafts ? old.drafts : client.getMailDrafts(),
      ]);
      if (status.last_error) failures.push(account);
      return { account, client, status, inbox, sent, drafts };
    } catch {
      failures.push(account);
      return old;
    }
  }));
  return { accounts, failures, boxes: mailboxes.filter((item): item is MailboxSummary => !!item) };
}

const newestFirst = (a: MailRow, b: MailRow) => b.date - a.date;

export function unifiedRows(boxes: MailboxSummary[], to: string) {
  const rows: Record<UnifiedTab, UnifiedRow[]> = { all: [], attention: [], review: [], waiting: [] };
  for (const { account, inbox, sent, drafts } of boxes) {
    const received = new Map(inbox.map((thread) => [thread.key, thread]));
    const replies = new Map(drafts.filter((d) => d.thread_key).map((d) => [d.thread_key, d]));
    const waiting = new Set<string>();
    for (const message of sent) {
      const row = {
        ...message, ...selection(account, { kind: "thread", key: message.key }),
        sender: `${to}: ${message.to || "—"}`,
      };
      const needsAnswer = !!replies.get(message.key)?.question;
      if (!received.has(message.key) && !needsAnswer) rows.all.push(row);
      if (message.awaiting_reply && !needsAnswer) {
        rows.waiting.push(row);
        waiting.add(message.key);
      }
    }
    for (const message of inbox) {
      const reply = replies.get(message.key);
      const row = {
        ...message, ...selection(account, { kind: "thread", key: message.key }),
        draftFile: reply && fileNames(reply).join(", "), draftQuestion: reply?.question?.prompt,
      };
      rows.all.push(row);
      // Unsorted unread messages are useful even when credit-based sorting is off.
      if (row.draftQuestion || (!message.reply_suppressed && !waiting.has(message.key) &&
          (message.category === "needs_reply" || (!message.category && message.unread)))) {
        rows.attention.push(row);
      }
    }
    for (const draft of drafts) {
      const opened: Opened = draft.thread_key && received.has(draft.thread_key)
        ? { kind: "thread", key: draft.thread_key }
        : { kind: "draft", id: draft.id };
      const row = {
        ...selection(account, opened), date: draft.updated_at, sender: `${to}: ${draft.to}`,
        subject: draft.subject, unread: false, draftFile: fileNames(draft).join(", "),
        draftQuestion: draft.question?.prompt,
      };
      if (draft.question) {
        // A question can precede the very first draft, including for archived mail.
        if (opened.kind === "draft") {
          rows.all.push(row);
          rows.attention.push(row);
        }
      } else if (draft.to.trim() && draft.body.trim() && !draft.interrupted) {
        rows.review.push(row);
      }
    }
  }
  for (const list of Object.values(rows)) list.sort(newestFirst);
  return rows;
}

export async function searchAccounts(boxes: MailboxSummary[], words: string) {
  const failures: string[] = [];
  const groups = await Promise.all(boxes.map(async ({ client, account }) => {
    const response = await client.searchMail(words).catch(() => null);
    if (!response?.ok) {
      failures.push(account);
      return [];
    }
    return (response.results ?? []).map((r) => ({
      ...selection(account, r.thread_key
        ? { kind: "thread", key: r.thread_key, row: `${r.folder}/${r.uid}` }
        : { kind: "message", folder: r.folder, uid: r.uid }),
      sender: r.from, subject: r.subject, date: r.date, unread: r.unread,
      folder: r.folder_name || r.folder, has_attachments: r.has_attachments,
    }));
  }));
  return { rows: groups.flat().sort(newestFirst), failures };
}
