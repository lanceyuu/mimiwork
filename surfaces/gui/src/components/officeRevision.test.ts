import { describe, expect, it } from "vitest";
import { previewBlocks, REVIEW_REQUEST, reviewRows, revisionsFor } from "./officeRevision";
import type { Item } from "../types";

const original = '<h1 data-p="0">Project</h1><p data-p="1">Old <b>text</b></p>';
const revised = '<h1 data-p="0">Project</h1><p data-p="2"><del>Old text</del><ins>New <b>text</b></ins><sup class="doc-comment">2</sup></p>';
const feedback: Item = {
  kind: "user", text: "Feedback on `draft.docx` — 3 comments:\n1. (paragraph 2, starting “Old text”) Change this" +
    "\n   2. A nested point\n2. Add the date\n3. (paragraph 1, starting “Project”) Shorten\n\n" + REVIEW_REQUEST,
};

function thread(reply: string): Item[] {
  return [feedback, { kind: "assistant", text: "[Read](artifact:updated%20report.docx)\n\n" + reply }];
}

describe("Review changes", () => {
  it("uses a unique changed passage in the revised copy and preserves every unanswered note", () => {
    const [review] = revisionsFor(thread("1. Paragraph 2, Rewrote “New text”\n2. Question, Which date?"), [],
      "updated report.docx", "/tmp/updated report.docx");
    const rows = reviewRows(review, previewBlocks(revised, true), previewBlocks(original, true));
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ at: 3, addressed: true, comment: { text: "Change this\n2. A nested point" } });
    expect(rows[1]).toMatchObject({ addressed: false, answer: { question: true, summary: "Which date?" } });
    expect(rows[2]).toMatchObject({ addressed: false, at: 1 });
  });

  it("never counts unsupported claims, unchanged or deleted text, duplicate reports or ambiguous matches", () => {
    const current = previewBlocks(revised, true);
    for (const reply of [
      "1. Paragraph 3, Updated “Old text”", "1. Paragraph 1, Updated “Project”", "1. Paragraph 3, Done",
      "1. Paragraph 1, Changed “new words”", "1. Paragraph 3, Updated “New text”\n1. Question, Did it change?",
      "1. Slide 3, Updated “New text”",
    ]) {
      const [review] = revisionsFor(thread(reply), [], "updated report.docx", "updated report.docx");
      expect(reviewRows(review, current, previewBlocks(original, true)).some((r) => r.addressed)).toBe(false);
    }
    const [review] = revisionsFor(thread("1. Paragraph 3, Updated “New text”"), [], "updated report.docx", "updated report.docx");
    expect(reviewRows(review, current)[0].addressed).toBe(false);
    current.set(4, "New text");
    expect(reviewRows(review, current, previewBlocks(original, true))[0].addressed).toBe(false);
  });

  it("does not bind another turn's link or another folder's file to this comment", () => {
    const items = thread("1. Question, When?");
    expect(revisionsFor(items, [], "other/updated report.docx", "other/updated report.docx")).toEqual([]);
    const unrelated: Item[] = [feedback, { kind: "user", text: "New request" }, items[1]];
    expect(revisionsFor(unrelated, [], "updated report.docx", "updated report.docx")).toEqual([]);
    const copies = thread("[Second](artifact:other.docx)");
    expect(revisionsFor(copies, [], "updated report.docx", "updated report.docx")).toEqual([]);
    expect(revisionsFor(copies, [], "draft.docx", "draft.docx")[0].comments).toHaveLength(3);
  });

  it("finds a copy after an unrelated link and follows a moved, unanswered paragraph", () => {
    const items: Item[] = [feedback, { kind: "assistant", text:
      "[Notes](artifact:notes.txt), [Copy](file:///C:/Work/Report.docx)\n\n1. Question, What should change?" }];
    const [review] = revisionsFor(items, [], "Report.docx", "C:\\Work\\Report.docx");
    const rows = reviewRows(review, previewBlocks('<p data-p="2">Old text</p>', true), previewBlocks(original, true));
    expect(rows[0]).toMatchObject({ at: 3, addressed: false, answer: { question: true } });
  });

  it("tracks a request sent from Revise and navigates to the new slide number after a move", () => {
    const items: Item[] = [
      { kind: "user", text: 'Please revise the file "brief.pptx".\n\nChanges I want:\nFix the amount\n\n' +
        "Keep the original and save a revised copy. Check the requested changes and give me a link to the revised file." },
      { kind: "assistant", text: '[Copy](new.pptx)\n1. **Slide 5**, Increased the amount "Total 187"' },
    ];
    const [review] = revisionsFor(items, [], "new.pptx", "/tmp/new.pptx");
    const slide = (n: number) => '<section data-slide="6"><div class="slide-no">Slide 6</div><h2>Total</h2><p>' + n + '</p></section>';
    expect(reviewRows(review, previewBlocks(slide(187), false), previewBlocks(slide(180), false))[0])
      .toMatchObject({ addressed: true, at: 6, comment: { text: "Fix the amount" } });
  });
});
