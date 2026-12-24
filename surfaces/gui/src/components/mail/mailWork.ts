// What the reader keeps for a conversation besides its mail: the comments, and the draft
// of the reply. Both are saved as they are typed.
import { useCallback, useEffect, useRef, useState } from "react";
import type { MailSources } from "./MailSourcesPanel";
import { useMailbox } from "./mailbox";
import {
  type MailComment,
  type MailDraft,
  type MailDraftFields,
  type MailFile,
  type MailReply,
  type MailAudience,
  type MailWritingOptions,
} from "../../api";

export const OFFLINE = "Could not reach MimiWork. Try again.";
const SAVE_AFTER_MS = 600;
// What a call that never reached the sidecar is taken to have answered.
const offline = (): MailReply & {
  draft?: undefined; text?: undefined; subject?: undefined; note?: undefined; question?: undefined; files?: undefined;
} => ({
  ok: false,
  error: OFFLINE,
});

/** Save a value a moment after it last changed. `flush` saves at once and answers only
 *  when nothing is on its way or waiting any more, saying whether everything is saved.
 *  Leaving the screen flushes.
 *
 *  Saves go out one at a time, in the order they were made, so an older one can never
 *  land on top of a newer one. One that fails is kept and tried again with the next save,
 *  unless something newer has been typed since, or `drop` was called, or what is being
 *  saved has changed (a different draft): then it is let go, because writing it later
 *  would put old text over new, or into the wrong place. */
export function useAutosave<T>(save: (value: T) => Promise<MailReply>) {
  const waiting = useRef<{ value: T; turn: number } | null>(null);
  // Counts what has been handed over to be saved, so a failed save can tell whether
  // anything newer has been handed over since.
  const turns = useRef(0);
  const timer = useRef(0);
  const last = useRef<Promise<boolean>>(Promise.resolve(true));
  // Moves whenever what is waiting, or on its way, stops belonging here.
  const era = useRef(0);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const flush = useCallback((): Promise<boolean> => {
    window.clearTimeout(timer.current);
    const taken = waiting.current;
    waiting.current = null;
    const born = era.current;
    last.current = last.current.then(async () => {
      // Nothing new to save, but an earlier save may have failed and been put back.
      const next = taken ?? (born === era.current ? waiting.current : null);
      if (!next) return true;
      if (next === waiting.current) waiting.current = null;
      setSaving(true);
      const reply = await save(next.value).catch(offline);
      if (born !== era.current) return reply.ok;
      if (next.turn === turns.current) {
        if (!reply.ok) waiting.current = next;
        setSaving(false);
        setError(reply.ok ? "" : reply.error || OFFLINE);
      }
      return reply.ok;
    });
    return last.current;
  }, [save]);

  const queue = useCallback(
    (value: T) => {
      turns.current += 1;
      setSaving(true);
      waiting.current = { value, turn: turns.current };
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => void flush(), SAVE_AFTER_MS);
    },
    [flush],
  );

  /** Forget what is waiting or on its way: what it belonged to was sent or discarded. */
  const drop = useCallback(() => {
    window.clearTimeout(timer.current);
    waiting.current = null;
    era.current += 1;
    setSaving(false);
    setError("");
  }, []);

  // When the screen is left, or what is being saved changes, what is waiting is saved to
  // where it belongs, and anything that fails after that is let go.
  useEffect(
    () => () => {
      void flush();
      era.current += 1;
    },
    [flush],
  );
  return { queue, flush, drop, error, saving };
}

export interface MailNotes {
  comments: MailComment[];
  note: string;
}

/** A conversation's comments and free note. Until they have loaded nothing can be added,
 *  because saving is always the whole list and would replace what is stored. */
export function useMailComments(key: string) {
  const { client: { getMailComments, putMailComments } } = useMailbox();
  const [notes, setNotes] = useState<MailNotes | null>(null);
  const [loadError, setLoadError] = useState("");
  const save = useCallback((value: MailNotes) => putMailComments(key, value.comments, value.note), [key, putMailComments]);
  const { queue, flush, error } = useAutosave(save);

  useEffect(() => {
    if (!key) return;
    let alive = true;
    getMailComments(key)
      .then((reply) => {
        if (!alive) return;
        if (!reply.ok) return setLoadError(reply.error || OFFLINE);
        setNotes({ comments: reply.comments ?? [], note: reply.note ?? "" });
      })
      .catch(() => alive && setLoadError(OFFLINE));
    return () => {
      alive = false;
    };
  }, [key, getMailComments]);

  const change = useCallback(
    (next: MailNotes) => {
      setNotes(next);
      queue(next);
    },
    [queue],
  );

  return {
    comments: notes?.comments ?? [],
    note: notes?.note ?? "",
    loaded: notes !== null,
    error: loadError || error,
    change,
    flush,
  };
}

/** Nothing in this draft is the user's own yet, so nothing is lost when it goes. */
export const isUntouched = (d: MailDraft): boolean =>
  !d.body.trim() && !d.drive_file && !d.question && (d.forward || !d.files?.length)
  && (d.reply || !(d.to + d.cc + (d.forward ? "" : d.subject)).trim());

/** The names of the files that go with this draft. */
export const fileNames = ({ files = [], drive_file }: Pick<MailDraft, "files" | "drive_file">): string[] =>
  [...files, ...(drive_file ? [drive_file] : [])].map((file) => file.name);

export type MailBusy = "" | "starting" | "writing" | "sending";
/** The message a reply answers. */
export interface MailAnswer {
  folder: string;
  uid: number;
  message_id: string;
}

// Keep only reviewed fields in the current reader. Do not retain private notes,
// source snippets, attachment identifiers or a second on-disk mail archive.
export type SentCopy = Pick<MailDraft, "to" | "cc" | "subject" | "body" | "quote"> & {
  /** The names of the files that went with it. */
  files: string[];
  at: number;
};
export type OnSent = (note: string, copy?: SentCopy) => void;

const asDataUrl = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

/** The draft being written: a reply to a conversation, or a new message. `id` is the
 *  draft to open, or "" when there is none yet. `saveNotes` saves the conversation's
 *  comments at once and says whether it could: before Mimi reads them, and before a send
 *  clears them. `onSent` is told when the message has gone. `onSendFailed` is told why a
 *  send failed only when the screen that asked for it has been left, since nothing there
 *  can show the reason any more. */
export function useMailDraft(
  id: string,
  saveNotes: () => Promise<boolean>,
  onSent: OnSent,
  onSendFailed: (reason: string) => void,
) {
  const { client: {
    attachMailFile, createMailDraft, deleteMailDraft, detachMailFile, getMailDraft, sendMailDraft,
    updateMailDraft, writeMailReply,
  } } = useMailbox();
  const [sources, setSources] = useState<MailSources>({});
  const [draft, setDraft] = useState<MailDraft | null>(null);
  const [busy, setBusy] = useState<MailBusy>("");
  const [audience, setAudience] = useState<MailAudience>("default");
  const pending = draft?.question;
  const [error, setError] = useState("");
  // The last failure was Mimi not writing, which is worth reporting; a bad address is not.
  const [modelFailed, setModelFailed] = useState(false);
  // What the editor held before Mimi last wrote over it, so it can be put back.
  const [before, setBefore] = useState<string | null>(null);
  // Files are on their way to the draft. It can be written on meanwhile, but not sent.
  const [attaching, setAttaching] = useState(false);
  const here = useRef(true);
  // A new reply can be created and written in a single action. Carry its id
  // with the edit so retries target the draft that was actually written.
  const save = useCallback((value: { id: string; fields: MailDraftFields }) =>
    updateMailDraft(value.id, value.fields), [updateMailDraft]);
  const saver = useAutosave(save);

  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);

  useEffect(() => {
    if (!id) return;
    let alive = true;
    getMailDraft(id)
      .then((reply) => {
        if (!alive) return;
        if (reply.ok && reply.draft) {
          setDraft(reply.draft);
          if (reply.draft.question?.audience) setAudience(reply.draft.question.audience);
        }
        else setError(reply.error || OFFLINE);
      })
      .catch(() => alive && setError(OFFLINE));
    return () => {
      alive = false;
    };
  }, [id, getMailDraft]);

  const fail = (reason: string | undefined, model = false) => {
    setBusy("");
    setError(reason || OFFLINE);
    setModelFailed(model);
  };

  const edit = (fields: MailDraftFields) => {
    if (!draft) return;
    const next = { ...draft, ...fields };
    setError("");
    setDraft(next);
    saver.queue({ id: draft.id, fields: { to: next.to, cc: next.cc, subject: next.subject, body: next.body, ...(next.drive_file !== undefined ? { drive_file: next.drive_file } : {}) } });
  };

  const filed = (id: string, files?: MailFile[]) =>
    files && setDraft((now) => (now?.id === id ? { ...now, files } : now));

  /** Keep files from the computer with the draft, one after another. */
  const attach = async (files: File[]) => {
    if (!draft || !files.length) return;
    setAttaching(true);
    setError("");
    for (const file of files) {
      const data = await asDataUrl(file).catch(() => "");
      const reply = await attachMailFile(draft.id, file.name, data).catch(offline);
      if (!reply.ok) {
        fail(reply.error);
        break;
      }
      filed(draft.id, reply.files);
    }
    setAttaching(false);
  };

  const detach = async (file: string) => {
    if (!draft) return;
    const reply = await detachMailFile(draft.id, file).catch(offline);
    if (!reply.ok) return fail(reply.error);
    // The file that did not fit may have been the reason for the one on screen.
    setError("");
    filed(draft.id, reply.files);
  };

  const create = async (from: Parameters<typeof createMailDraft>[0]): Promise<MailDraft | null> => {
    setBusy("starting");
    setError("");
    const reply = await createMailDraft(from).catch(offline);
    if (!reply.ok || !reply.draft) {
      fail(reply.error);
      return null;
    }
    setBusy("");
    return reply.draft;
  };

  /** Start the reply to a message. Gives back the draft, or null with `error` set. */
  const start = async (answer: MailAnswer, replyAll = false): Promise<MailDraft | null> => {
    const made = await create({ folder: answer.folder, uid: answer.uid, reply_all: replyAll });
    if (made) setDraft(made);
    if (made?.question?.audience) setAudience(made.question.audience);
    return made;
  };

  /** Start a message that passes this one on. It is a draft of its own, not the one here. */
  const forward = ({ folder, uid }: { folder: string; uid: number }) => create({ folder, uid, forward: true });

  /** Start a message to an address in the email, with what its link asks for. It too is a
   *  draft of its own. */
  const writeTo = async (asked: MailDraftFields): Promise<MailDraft | null> => {
    const made = await create(undefined);
    if (!made) return null;
    setBusy("starting");
    const saved = await updateMailDraft(made.id, asked).catch(offline);
    if (!saved.ok) {
      fail(saved.error);
      return null;
    }
    setBusy("");
    return made;
  };

  const dismissQuestion = async () => {
    if (!draft || !pending || busy) return;
    setBusy("starting");
    setError("");
    if (!await saver.flush()) return fail(OFFLINE);
    const result = await updateMailDraft(draft.id, { resolve_question: pending.id }).catch(offline);
    if (!result.ok) return fail(result.error);
    setDraft({ ...draft, question: undefined });
    setBusy("");
  };

  /** Have Mimi write the reply from the comments, or a new message from the guidance. With
   *  no draft yet, or with one left empty on an earlier message of the conversation, the
   *  reply is started for `answer`. */
  const write = async (answer: MailAnswer, guidance = "", decision?: { question: string; answer: string }) => {
    if (pending && !decision) return;
    const stale = !!draft && !pending && !draft.drive_file && !draft.files?.length && !draft.body.trim()
      && !!answer.message_id && draft.answers_id !== answer.message_id;
    const started = !draft || stale;
    const target = started ? await start(answer) : draft;
    if (!target || (target.question && !decision)) return;
    setBusy("writing");
    setError("");
    // What was just typed must be saved first: the comments, because Mimi reads the saved
    // ones, and the draft, because a save still waiting would put the old text back over
    // hers. If either cannot be saved, she is not asked.
    const saved = await Promise.all([saveNotes(), saver.flush()]);
    if (!saved.every(Boolean)) return fail(OFFLINE);
    const options: MailWritingOptions = {};
    // The writer can be a cloud model. Build its context only from checked
    // Slack messages, never from the combined list of previews.
    if (sources.slack?.length) {
      options.context = sources.slack.map((r) => r.title + "\n" + r.text).join("\n\n")
        .replace(/(?:https?:\/\/|www\.)[^\s<>]+/gi, "[link omitted]");
    }
    if (audience !== "default") options.audience = audience;
    if (decision) {
      options.answers = [...(pending?.answers ?? []), decision];
      guidance = pending?.guidance ?? guidance;
    }
    const reply = await (Object.keys(options).length
      ? writeMailReply(target.id, guidance, options)
      : writeMailReply(target.id, guidance)).catch(offline);
    if (reply.ok && reply.question) {
      setDraft({ ...target, question: reply.question });
      setBusy("");
      return;
    }
    if (!reply.ok || !reply.text) {
      if (started) {
        // A reply started only to be written, and not written, is not left under Drafts.
        await deleteMailDraft(target.id).catch(offline);
        setDraft(null);
      }
      return fail(reply.error, true);
    }
    const body = reply.text;
    // A new message comes with a subject. One the user has chosen stays.
    const fields: MailDraftFields = reply.subject && !target.subject.trim() ? { body, subject: reply.subject } : { body };
    if (pending) {
      // Only a successful save of the new text can unlock sending. A failed
      // request leaves the question available for another attempt.
      const saved = await updateMailDraft(target.id, { body, resolve_question: pending.id }).catch(offline);
      if (!saved.ok) return fail(saved.error);
    } else {
      saver.queue({ id: target.id, fields });
      await saver.flush();
    }
    setBefore(target.body.trim() ? target.body : null);
    setDraft((now) => (now ? { ...now, ...fields, question: undefined } : now));
    setBusy("");
  };

  /** Put back what the editor held before Mimi wrote over it. */
  const restore = () => {
    if (before === null) return;
    edit({ body: before });
    setBefore(null);
  };

  const send = async () => {
    if (!draft || pending) return;
    setBusy("sending");
    setError("");
    // Never send text older than what is on screen. The comments are saved too: sending
    // clears them, and one still waiting to be saved would come back afterwards.
    const saved = await Promise.all([saveNotes(), saver.flush()]);
    if (!saved.every(Boolean)) return fail(OFFLINE);
    const { to, cc, subject, body, files = [], drive_file } = draft;
    const reply = await sendMailDraft(draft.id, { to, cc, subject, body, files, ...(drive_file ? { drive_file } : {}) }).catch(offline);
    if (!reply.ok) {
      if (!here.current) onSendFailed(reply.error || OFFLINE);
      return fail(reply.error);
    }
    saver.drop();
    setBusy("");
    if (!here.current) return onSent(reply.note || "");
    setDraft(null);
    onSent(reply.note || "", {
      to, cc, subject, body, quote: draft.quote, at: Date.now(),
      files: fileNames(draft),
    });
  };

  /** Delete the draft. Says whether it is gone. */
  const discard = async (): Promise<boolean> => {
    if (!draft) return false;
    const reply = await deleteMailDraft(draft.id).catch(offline);
    if (!reply.ok) {
      fail(reply.error);
      return false;
    }
    saver.drop();
    setDraft(null);
    setSources({});
    setBefore(null);
    return true;
  };

  return {
    sources, setSources,
    draft,
    busy,
    error: error || saver.error,
    modelFailed: modelFailed && !!error,
    saving: saver.saving,
    retrySave: saver.error ? () => { setError(""); void saver.flush(); } : undefined,
    canRestore: before !== null,
    audience, setAudience,
    question: pending?.had_sources && sources.slack?.length ? { ...pending, had_sources: false } : pending,
    dismissQuestion,
    attaching,
    attach,
    detach,
    edit,
    start,
    forward,
    writeTo,
    write,
    restore,
    send,
    discard,
  };
}
