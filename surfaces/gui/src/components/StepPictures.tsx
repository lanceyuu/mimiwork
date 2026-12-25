/** The small pictures on an automation's cards: one scene for each kind of work, drawn in
 *  the card's own colour, so they follow the light and the dark theme.
 *
 *  Drawn, not generated: a generated picture costs credits for every automation, goes out
 *  of date with every edit and misspells the words in it. */
import type { ReactNode } from "react";

export type PictureKind =
  | "search" | "read" | "mail" | "write" | "translate" | "run" | "check" | "compare"
  | "save" | "publish" | "send" | "chart" | "draw" | "sort" | "other" | "more" | "keep";

// s: solid, m: a lighter shade, w: paper with an outline, l: a line
const PICTURES: Record<PictureKind, ReactNode> = {
  search: (
    <>
      <rect className="w" x="34" y="14" width="74" height="50" rx="6" />
      <path className="m" d="M34 20a6 6 0 0 1 6-6h62a6 6 0 0 1 6 6v5H34z" />
      <path className="l thin" d="M43 35h30M43 44h22M43 53h26" />
      <circle className="w" cx="100" cy="44" r="14" />
      <path className="l thick" d="m111 55 11 11" />
    </>
  ),
  read: (
    <>
      <path className="w" d="M80 24c-9-7-22-9-36-8v42c14-1 27 1 36 8 9-7 22-9 36-8V16c-14-1-27 1-36 8z" />
      <path className="l" d="M80 24v42" />
      <path className="l thin" d="M53 27c7 0 13 1 18 4M53 37c7 0 13 1 18 4M107 27c-7 0-13 1-18 4M107 37c-7 0-13 1-18 4" />
      <path className="s" d="M98 14.6c3-.3 6-.5 9-.5v17l-4.500-4-4.500 4.400z" />
    </>
  ),
  mail: (
    <>
      <path className="m" d="m44 34 36-24 36 24z" />
      <rect className="w" x="55" y="16" width="50" height="38" rx="4" />
      <path className="l thin" d="M64 26h32M64 34h20" />
      <path className="w" d="M44 34v28a4 4 0 0 0 4 4h64a4 4 0 0 0 4-4V34L80 54z" />
    </>
  ),
  write: (
    <>
      <path className="w" d="M50 10h42l14 14v42a4 4 0 0 1-4 4H50a4 4 0 0 1-4-4V14a4 4 0 0 1 4-4z" />
      <path className="m" d="M92 10v14h14z" />
      <path className="l thin" d="M56 26h24M56 36h38M56 46h30M56 56h16" />
      <path className="s" d="m84 62 3-11 26-26a4 4 0 0 1 6 0l2 2a4 4 0 0 1 0 6L95 59z" />
    </>
  ),
  translate: (
    <>
      <path className="m" d="M40 12h42a6 6 0 0 1 6 6v22a6 6 0 0 1-6 6H56l-10 9v-9h-6a6 6 0 0 1-6-6V18a6 6 0 0 1 6-6z" />
      <text x="61" y="36" textAnchor="middle" className="t">A</text>
      <path className="w" d="M78 28h42a6 6 0 0 1 6 6v22a6 6 0 0 1-6 6h-6v9l-10-9H78a6 6 0 0 1-6-6V34a6 6 0 0 1 6-6z" />
      <text x="99" y="52" textAnchor="middle" className="t">文</text>
    </>
  ),
  run: (
    <>
      <rect className="w" x="36" y="12" width="88" height="54" rx="7" />
      <path className="m" d="M36 19a7 7 0 0 1 7-7h74a7 7 0 0 1 7 7v5H36z" />
      <path className="s" d="M44 16.500h4v3h-4zM52 16.500h4v3h-4z" />
      <path className="l" d="m49 34 9 8-9 8M65 51h16" />
      <path className="l thin" d="M65 35h40M88 43h22" />
    </>
  ),
  check: (
    <>
      <rect className="w" x="50" y="13" width="60" height="57" rx="6" />
      <rect className="s" x="68" y="8" width="24" height="10" rx="4" />
      <path className="l" d="m59 31 4 4 7-8M59 45l4 4 7-8M59 59l4 4 7-8" />
      <path className="l thin" d="M78 32h22M78 46h16M78 60h20" />
    </>
  ),
  compare: (
    <>
      <rect className="w" x="32" y="14" width="38" height="48" rx="5" />
      <rect className="m" x="90" y="14" width="38" height="48" rx="5" />
      <path className="l thin" d="M40 25h22M40 34h14M40 43h22M98 25h22M98 34h22M98 43h14" />
      <circle className="w" cx="80" cy="52" r="15" />
      <path className="l" d="M72 48h15l-4-4M88 56H73l4 4" />
    </>
  ),
  save: (
    <>
      <path className="m" d="M42 26a5 5 0 0 1 5-5h20l7 8h39a5 5 0 0 1 5 5v28a5 5 0 0 1-5 5H47a5 5 0 0 1-5-5z" />
      <path className="w" d="M62 8h26l10 10v30H62z" />
      <path className="l thin" d="M70 22h12M70 30h20" />
      <path className="w" d="M36 42a4 4 0 0 1 4-5h80a4 4 0 0 1 4 5l-5 22a5 5 0 0 1-5 4H46a5 5 0 0 1-5-4z" />
    </>
  ),
  publish: (
    <>
      <circle className="w" cx="74" cy="40" r="28" />
      <path className="l thin" d="M46 40h56M74 12c-17 17-17 39 0 56M74 12c17 17 17 39 0 56" />
      <circle className="s" cx="106" cy="54" r="15" />
      <path className="l paper" d="M106 61V48m-6 5 6-6 6 6" />
    </>
  ),
  send: (
    <>
      <path className="l dash" d="M30 60c14 6 24-2 22-10s-12-4-8 4 18 8 27 1" />
      <path className="w" d="m64 34 62-22-20 52-15-19z" />
      <path className="m" d="m91 45 35-33-20 52z" />
      <path className="l" d="m91 45 35-33" />
    </>
  ),
  chart: (
    <>
      <path className="l" d="M40 12v54h82" />
      <rect className="m" x="50" y="44" width="13" height="22" rx="2" />
      <rect className="m" x="70" y="32" width="13" height="34" rx="2" />
      <rect className="s" x="90" y="38" width="13" height="28" rx="2" />
      <path className="l" d="m48 34 22-12 20 7 26-17" />
      <circle className="s" cx="116" cy="12" r="4" />
    </>
  ),
  draw: (
    <>
      <rect className="w" x="42" y="11" width="76" height="55" rx="6" />
      <circle className="s" cx="101" cy="27" r="6" />
      <path className="m" d="M43 60 65 34l15 17 11-11 26 24a5 5 0 0 1-5 2H48a5 5 0 0 1-5-6z" />
    </>
  ),
  sort: (
    <>
      <rect className="m" x="36" y="16" width="38" height="13" rx="4" />
      <rect className="w" x="36" y="33" width="38" height="13" rx="4" />
      <rect className="s" x="36" y="50" width="38" height="13" rx="4" />
      <path className="l" d="M83 40h13m-5-5 5 5-5 5" />
      <rect className="w" x="105" y="14" width="22" height="22" rx="5" />
      <rect className="m" x="105" y="43" width="22" height="22" rx="5" />
    </>
  ),
  other: (
    <>
      <path className="l dash" d="M52 52c10-28 46 14 56-24" />
      <circle className="w" cx="50" cy="53" r="11" />
      <circle className="s" cx="80" cy="41" r="6" />
      <circle className="m" cx="110" cy="26" r="13" />
      <path className="l" d="m104 26 4 4 8-8" />
    </>
  ),
  more: (
    <>
      <rect className="m" x="62" y="10" width="50" height="40" rx="6" />
      <rect className="m" x="55" y="18" width="50" height="40" rx="6" />
      <rect className="w" x="48" y="26" width="50" height="40" rx="6" />
      <path className="s" d="M58 43h6v6h-6zM70 43h6v6h-6zM82 43h6v6h-6z" />
    </>
  ),
  keep: (
    <>
      <path className="w" d="M58 8h44v36H58z" />
      <path className="l" d="m70 25 7 7 13-14" />
      <path className="m" d="m38 42 9-16h11v16zM122 42l-9-16h-11v16z" />
      <path className="w" d="M38 42h24l5 9h26l5-9h24v19a6 6 0 0 1-6 6H44a6 6 0 0 1-6-6z" />
    </>
  ),
};

export function StepPicture({ kind }: { kind: PictureKind }) {
  return (
    <svg className="story-pic" viewBox="0 0 160 78" aria-hidden="true" data-no-translate>
      {PICTURES[kind]}
    </svg>
  );
}

/** A clock with the hands where they stand when the automation runs. */
export function ClockPicture({ time }: { time?: string }) {
  const [h, m] = (time || "10:10").split(":").map(Number);
  return (
    <svg className="story-pic" viewBox="0 0 160 78" aria-hidden="true">
      <circle className="w" cx="80" cy="39" r="30" />
      <path className="l thin" d="M80 14v4M80 60v4M55 39h4M101 39h4" />
      {time ? (
        <g style={{ transform: "translate(80px, 39px)" }}>
          <path className="l" d="M0 0v-13" data-hand="hour" transform={`rotate(${((h % 12) + m / 60) * 30})`} />
          <path className="l" d="M0 0v-20" data-hand="minute" transform={`rotate(${m * 6})`} />
        </g>
      ) : (
        <path className="l" d="M67 39a13 13 0 1 1 4 9m-4-9-5-4m5 4 4-5" />
      )}
      {time && <circle className="s" cx="80" cy="39" r="3" />}
    </svg>
  );
}
