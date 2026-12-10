import { describe, expect, it } from "vitest";

// The owner's rule (10 December 2026): no emoji anywhere in the interface. They draw
// differently on every platform; the app has its own line icons in components/Icon.tsx.
const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2728}\u{26A0}\u{FE0F}]/u;

const sources = import.meta.glob<string>(["./**/*.{ts,tsx,css}", "!./**/*.test.{ts,tsx}"], {
  query: "?raw",
  import: "default",
  eager: true,
});

describe("the interface", () => {
  it("draws its own icons and never an emoji", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(100);
    const found = Object.entries(sources).flatMap(([path, text]) =>
      text
        .split("\n")
        // Comments may still name the glyph an icon replaced.
        .filter((line) => EMOJI.test(line.replace(/\/\/.*$|\/\*.*$|^\s*\*.*$/, "")))
        .map((line) => `${path}: ${line.trim().slice(0, 80)}`),
    );
    expect(found).toEqual([]);
  });
});
