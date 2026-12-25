/** To and Cc: who is offered while typing, and what picking someone writes. */
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const PEOPLE = [
  "Juan Perez <juan@example.com>", "Ana Lopez <ana@example.com>", '"Berg, Marek" <marek@example.com>', "desk@example.org",
];
const api = vi.hoisted(() => ({ getMailPeople: vi.fn() }));
vi.mock("../../api", () => api);

import { lastEntry, MailAddressField, matchPeople } from "./MailAddressField";

afterEach(cleanup);

describe("matchPeople", () => {
  it("looks at the entry being typed, not inside a quoted name or at those before it", () => {
    expect(lastEntry('"Berg, Marek" <m@x>')).toBe(0);
    expect(lastEntry('"Berg, Ma')).toBe(0);
    expect(lastEntry("Ana <a@x>; ju")).toBe(10);
    expect(matchPeople(PEOPLE, "Ana Lopez <ana@example.com>, ma")).toEqual(['"Berg, Marek" <marek@example.com>']);
    expect(matchPeople(PEOPLE, "Ana Lopez <ana@example.com>, ")).toEqual([]);
  });

  it("finds a name typed without its accents, and its words in any order", () => {
    const people = ["José Müller <jm@example.com>", "Juan Andersson <j@example.com>", "Bjørn Dahl <bd@example.com>"];
    expect(matchPeople(people, "muller jose")).toEqual([people[0]]);
    expect(matchPeople(people, "JOSÉ")).toEqual([people[0]]);
    expect(matchPeople(people, "bjorn")).toEqual([people[2]]);
    expect(matchPeople(people, "jose dahl")).toEqual([]);
    // "an" is inside Juan and also begins Andersson.
    expect(matchPeople(["Hanna <h@example.com>", people[1]], "an")[0]).toBe(people[1]);
  });

  it("puts a word that begins with it first, and leaves out who is there already", () => {
    expect(matchPeople(PEOPLE, "an")).toEqual(["Ana Lopez <ana@example.com>", "Juan Perez <juan@example.com>"]);
    expect(matchPeople(PEOPLE, "ANA@example.com, an")).toEqual(["Juan Perez <juan@example.com>"]);
  });
});

function Field() {
  const [value, setValue] = useState("");
  return <MailAddressField label="To" testId="to" value={value} disabled={false} onChange={setValue} />;
}

describe("MailAddressField", () => {
  const type = async (text: string) => {
    api.getMailPeople.mockResolvedValue(PEOPLE);
    render(<Field />);
    const to = screen.getByLabelText("To") as HTMLInputElement;
    fireEvent.focus(to);
    fireEvent.change(to, { target: { value: text } });
    await screen.findByTestId("mail-people");
    return to;
  };

  it("picks with the keyboard, ready for the next person, and drops a comma nobody followed", async () => {
    const to = await type("an");
    fireEvent.keyDown(to, { key: "ArrowDown" });
    expect(screen.getAllByRole("option")[1].getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(to, { key: "Enter" });
    expect(to.value).toBe("Juan Perez <juan@example.com>, ");
    expect(screen.queryByTestId("mail-people")).toBeNull();
    fireEvent.change(to, { target: { value: `${to.value}desk` } });
    fireEvent.mouseDown(screen.getByRole("option"));
    expect(to.value).toBe("Juan Perez <juan@example.com>, desk@example.org, ");
    fireEvent.blur(to);
    expect(to.value).toBe("Juan Perez <juan@example.com>, desk@example.org");
  });

  it("closes with Escape and keeps what was typed", async () => {
    const to = await type("ana");
    fireEvent.keyDown(to, { key: "Escape" });
    expect(screen.queryByTestId("mail-people")).toBeNull();
    expect(to.value).toBe("ana");
  });
});
