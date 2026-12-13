import type { ArtifactInfo } from "../api";
import type { Item } from "../types";

// The transcript already belongs to one session and survives reopening it. Keep
// the review there rather than saving a second copy of private comments.
export const REVIEW_REQUEST = "Keep the original. Link the revised copy and tell me what changed for each comment.";
const REVISE_END = "Keep the original and save a revised copy. Check the requested changes and give me a link to the revised file.";

type Comment = { number: number; text: string; at?: number };
type Answer = { summary: string; question?: boolean; at?: number; quote?: string };
export type Revision = {
  source: string;
  copy?: string;
  comments: Comment[];
  answers: Map<number, Answer>;
  position: number;
  viewingCopy: boolean;
};

function request(text: string) {
  const match = /^Feedback on `(.+\.(?:docx|pptx))`[^\n]*\n/i.exec(text);
  let source: string;
  let notes: string;
  if (match && text.endsWith(REVIEW_REQUEST)) {
    source = match[1];
    notes = text.slice(match[0].length, -REVIEW_REQUEST.length).trim();
  } else {
    const revise = /^Please revise the file (".+\.(?:docx|pptx)")\.\n+Changes I want:\s*/i.exec(text);
    if (!revise || !text.endsWith(REVISE_END)) return;
    try { source = JSON.parse(revise[1]); } catch { return; }
    notes = text.slice(revise[0].length, -REVISE_END.length).trim();
  }
  if (!notes || typeof source !== "string") return;
  const comments: Comment[] = [];
  for (const line of notes.split("\n")) {
    const row = /^(\d+)[.)]\s+(.*)/.exec(line);
    if (!row) {
      if (comments.length) comments[comments.length - 1].text += "\n" + line.trim();
      else return { source, comments: [{ number: 1, text: notes }] };
      continue;
    }
    const location = /^\((?:paragraph|slide) (\d+)(?:, starting “.*?”)?\) (.*)$/i.exec(row[2]);
    comments.push({ number: Number(row[1]), text: location?.[2] ?? row[2],
      ...(location ? { at: Number(location[1]) } : {}) });
  }
  return { source, comments };
}

function responses(text: string, word: boolean) {
  const answers = new Map<number, Answer>();
  const seen = new Set<number>();
  for (const line of text.split("\n")) {
    const match = /^(\d+)[.)]\s+(Question|Paragraph|Slide)\s*(\d*)\s*[,，:—–-]\s*(.+)$/i.exec(line.trim().replace(/\*\*/g, ""));
    if (!match) continue;
    const number = Number(match[1]);
    // Conflicting reports do not establish which change belongs to this note.
    if (seen.has(number)) {
      answers.delete(number);
      continue;
    }
    seen.add(number);
    const kind = match[2].toLowerCase();
    if (kind === "question") {
      answers.set(number, { question: true, summary: match[4] });
    } else if (kind === (word ? "paragraph" : "slide") && Number(match[3]) > 0) {
      const excerpt = /[“"]([^”"]+)[”"][.。]?$/.exec(match[4]);
      answers.set(number, {
        at: Number(match[3]), summary: excerpt ? match[4].slice(0, excerpt.index).trim() : match[4],
        quote: excerpt?.[1],
      });
    }
  }
  return answers;
}

function clean(path: string) {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/(?=[a-z]:\/)/i, "");
}

function linkedPaths(text: string, word: boolean): string[] {
  const paths = [];
  for (const link of text.matchAll(/\]\(\s*<?(?:artifact:|file:\/\/)?([^\n>\[]+?\.(docx|pptx))>?\s*\)/gi)) {
    if (word !== (link[2].toLowerCase() === "docx")) continue;
    try {
      const path = clean(decodeURIComponent(link[1]));
      if (!/^[a-z]:\//i.test(path) && /^(?:[a-z][a-z0-9+.-]+:|\/\/)/i.test(path)) continue;
      paths.push(path);
    } catch { /* malformed URL */ }
  }
  return paths;
}

/** Only associate a copy with the turn that requested it. Two same-named
 * documents in different folders are different, even after a project move. */
export function revisionsFor(items: Item[], artifacts: ArtifactInfo[], path: string, target: string): Revision[] {
  if (!/\.(docx|pptx)$/i.test(path)) return [];
  const word = /\.docx$/i.test(path);
  const known = new Map(artifacts.map((file) => [clean(file.path), clean(file.abs_path || file.path)]));
  known.set(clean(path), clean(target));
  const resolve = (p: string) => known.get(clean(p)) ?? clean(p);
  const reviews: Revision[] = [];
  let reply = "";
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === "assistant" && item.text.trim() && !reply) reply = item.text;
    if (item.kind !== "user" && item.kind !== "connector") continue;
    const req = item.kind === "user" ? request(item.text.trim()) : undefined;
    if (req && word === /\.docx$/i.test(req.source)) {
      const source = resolve(req.source);
      const links = new Set(linkedPaths(reply, word).map(resolve));
      links.delete(source);
      const copy = links.size === 1 ? [...links][0] : undefined;
      const viewingCopy = copy === clean(target);
      if (viewingCopy || source === clean(target)) {
        reviews.push({ ...req, source, copy, viewingCopy, position: i, answers: responses(reply, word) });
      }
    }
    reply = "";
  }
  return reviews;
}

function normalize(text: string) {
  return text.replace(/\s+/g, " ").trim().normalize("NFC");
}

/** Extract the final wording, excluding deletions and superscript comment
 * numbers. The template is inert. It never mounts a second preview. */
export function previewBlocks(html: string, word: boolean) {
  const template = document.createElement("template");
  template.innerHTML = html;
  const root = template.content;
  root.querySelectorAll("del,.doc-comment,.slide-no").forEach((el) => el.remove());
  const blocks = new Map<number, string>();
  for (const el of root.querySelectorAll(word ? "[data-p]" : "[data-slide]")) {
    const number = word ? Number(el.getAttribute("data-p")) + 1 : Number(el.getAttribute("data-slide"));
    const lines = [...el.querySelectorAll("h2,p,th,td,aside")];
    const value = lines.length ? lines.map((p) => p.textContent).join(" ") : el.textContent;
    blocks.set(number, el.classList.contains("doc-del-p") ? "" : normalize(value ?? ""));
  }
  return blocks;
}

export function reviewRows(review: Revision, current: Map<number, string>, original?: Map<number, string>) {
  const previous = original && [...original.values()].join("\n");
  return review.comments.map((comment) => {
    const answer = review.answers.get(comment.number);
    const quote = normalize(answer?.quote || "");
    let at = review.viewingCopy ? answer?.at ?? comment.at : comment.at;
    let addressed = false;
    if (review.viewingCopy && !answer?.at && comment.at) {
      const unchanged = original?.get(comment.at);
      if (unchanged && current.get(comment.at) !== unchanged) {
        const moved = [...current].filter(([, text]) => text === unchanged);
        if (moved.length === 1) at = moved[0][0];
      }
    }
    if (review.viewingCopy && previous !== undefined && quote && !previous.includes(quote)) {
      // Word's visible paragraphs can skip empty paragraphs. A unique passage
      // is a better anchor than the number alone. An ambiguous match stays open.
      const matches = [...current].filter(([, text]) => text.includes(quote));
      if (matches.length === 1) {
        at = matches[0][0];
        addressed = true;
      }
    }
    return { comment, answer, at: at && current.has(at) ? at : undefined, addressed };
  });
}
