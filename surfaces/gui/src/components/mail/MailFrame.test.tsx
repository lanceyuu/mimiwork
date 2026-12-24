/** The frame an email is shown in: what it is given, and what it is never given. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("./disarm", async (original) => {
  const real = await original<typeof import("./disarm")>();
  return {
    ...real,
    // Stands in for an email that cannot be made inert.
    disarmEmail: (html: string, opts?: { images?: boolean }) =>
      html.includes("CANNOT-BE-MADE-SAFE") ? null : real.disarmEmail(html, opts),
  };
});

import { linkTarget, MailFrame } from "./MailFrame";

afterEach(cleanup);

const frame = () => screen.getByTestId("mail-frame") as HTMLIFrameElement;

describe("MailFrame", () => {
  it("turns scripts off in the frame and hands it only the disarmed email", () => {
    render(<MailFrame html='<p>Hi <a href="https://example.com/x">link</a></p>' text="Hi link" />);
    expect(frame().getAttribute("sandbox")).toBe("allow-same-origin");
    const given = frame().getAttribute("srcdoc")!;
    expect(given).toContain("Content-Security-Policy");
    expect(given).toContain('data-mail-href="https://example.com/x"');
    expect(given).not.toMatch(/\shref=/);
  });

  it("keeps remote images out until Show images is pressed", () => {
    render(<MailFrame html='<p><img src="https://x.example/logo.png"></p>' text="" />);
    expect(frame().getAttribute("srcdoc")).toContain("img-src data:;");
    fireEvent.click(screen.getByTestId("mail-show-images"));
    expect(frame().getAttribute("srcdoc")).toContain("img-src data: https:;");
    expect(screen.queryByTestId("mail-show-images")).toBeNull();
  });

  it("does not offer Show images for an email with nothing remote to show", () => {
    render(<MailFrame html='<p><img src="data:image/png;base64,AAAA"></p>' text="" />);
    expect(screen.queryByTestId("mail-show-images")).toBeNull();
  });

  it("shows the plain text, and no frame, for an email that cannot be made inert", () => {
    render(<MailFrame html="<p>CANNOT-BE-MADE-SAFE</p>" text="Only the words." />);
    expect(screen.queryByTestId("mail-frame")).toBeNull();
    expect(screen.getByTestId("mail-plain").textContent).toContain("Only the words.");
  });
});

describe("linkTarget", () => {
  it("shows a web address the way the browser reads it, and lets it be opened", () => {
    expect(linkTarget("HTTPS://Example.com/a b")).toEqual({ shown: "https://example.com/a%20b", openable: true });
  });

  it("turns an email address into the message its link asks for, and nothing the editor would not show", () => {
    const nothing = { to: "", cc: "", subject: "", body: "" };
    for (const [address, shown, asked] of [
      ["mailto:ana@example.com", "ana@example.com", { to: "ana@example.com" }],
      // An unsubscribe link works by the words it brings. A plus sign in one is a plus sign.
      ["mailto:leave+7@list.example?Subject=Leave%20it&body=Code%201+1%0D%0AThanks", "leave+7@list.example",
        { to: "leave+7@list.example", subject: "Leave it", body: "Code 1+1\nThanks" }],
      ["mailto:ana@example.com,ben@example.com?to=eve@example.com&cc=team@example.com", "ana@example.com,ben@example.com",
        { to: "ana@example.com,ben@example.com, eve@example.com", cc: "team@example.com" }],
      ["mailto:?subject=For%20a%20friend", "mailto:?subject=For%20a%20friend", { subject: "For a friend" }],
      ["mailto:ana@example.com?bcc=spy@evil.example&attach=/etc/passwd", "ana@example.com", { to: "ana@example.com" }],
      // Marks that turn text around are seen on the card and never reach the editor.
      ["mailto:\u202emoc.elpmaxe@evil.example", "%E2%80%AEmoc.elpmaxe@evil.example", { to: "moc.elpmaxe@evil.example" }],
      ["mailto:100%&more@example.com", "100%&more@example.com", { to: "100%&more@example.com" }],
    ] as const) {
      expect(linkTarget(address), address).toEqual({ shown, openable: false, write: { ...nothing, ...asked } });
    }
  });

  it("shows a look-alike host for what it is", () => {
    // The first letter is the Cyrillic letter that looks like a Latin a.
    expect(linkTarget("https://\u0430pple.com/").shown).toBe("https://xn--pple-43d.com/");
  });

  it("shows anything else without offering to open it, and without hidden marks", () => {
    expect(linkTarget("javascript:alert(1)")).toEqual({ shown: "javascript:alert(1)", openable: false });
    expect(linkTarget("#top")).toEqual({ shown: "#top", openable: false });
    expect(linkTarget("file\u202egpj.exe")).toEqual({ shown: "filegpj.exe", openable: false });
  });
});
