import { useId, useState } from "react";
import { useMailbox } from "./mailbox";
import { senderName } from "./MailList";

const SHOWN = 6;

/** Where the entry being typed begins: after the last comma or semicolon that is not
 *  inside a quoted name. */
export function lastEntry(value: string): number {
  const bare = value.replace(/"[^"]*"?/g, (name) => "x".repeat(name.length));
  return Math.max(bare.lastIndexOf(","), bare.lastIndexOf(";")) + 1;
}

/** Small letters without their accents, so "jose" finds José and "bjorn" Bjørn. */
const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/ø/g, "o");

/** The people who match every word typed, those with words that begin with them first. */
export function matchPeople(people: string[], value: string): string[] {
  const cut = lastEntry(value);
  const typed = plain(value.slice(cut)).split(/\s+/).filter(Boolean);
  if (!typed.length) return [];
  const already = value.slice(0, cut).toLowerCase();
  const begins = (text: string) => typed.every((word) => {
    for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1))
      if (at === 0 || !/[\p{L}\p{N}]/u.test(text[at - 1])) return true;
    return false;
  });
  return people
    .map((person) => ({ person, text: plain(person) }))
    .filter(({ person, text }) => typed.every((word) => text.includes(word)) && !already.includes(addressOf(person).toLowerCase()))
    .map(({ person, text }) => ({ person, first: begins(text) }))
    .sort((a, b) => Number(b.first) - Number(a.first))
    .slice(0, SHOWN)
    .map(({ person }) => person);
}

const addressOf = (person: string) => person.match(/<([^>]*)>\s*$/)?.[1] ?? person;

/** To or Cc. Typing part of a name or an address offers the people in this mailbox. */
export function MailAddressField({ label, value, disabled, testId, autoFocus, onChange }: {
  label: string;
  value: string;
  disabled: boolean;
  testId: string;
  autoFocus?: boolean;
  onChange: (value: string) => void;
}) {
  const { client } = useMailbox();
  const id = useId();
  const [people, setPeople] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(0);
  const found = open && !disabled ? matchPeople(people, value) : [];

  const pick = (person: string) => {
    const before = value.slice(0, lastEntry(value));
    onChange(`${before}${before ? " " : ""}${person}, `);
    setOpen(false);
  };
  const press = (event: React.KeyboardEvent) => {
    // While an input method is composing, Enter and the arrows belong to it.
    if (!found.length || event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown") setAt((at + 1) % found.length);
    else if (event.key === "ArrowUp") setAt((at + found.length - 1) % found.length);
    else if (event.key === "Enter" || event.key === "Tab") pick(found[at] ?? found[0]);
    else if (event.key === "Escape") setOpen(false);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div className="mail-field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        className="tmpl-input"
        data-testid={testId}
        disabled={disabled}
        value={value}
        autoFocus={autoFocus}
        autoComplete="off"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={found.length > 0}
        aria-controls={`${id}-people`}
        aria-activedescendant={found.length ? `${id}-${at}` : undefined}
        onFocus={() => {
          if (!people.length) void client.getMailPeople().then(setPeople).catch(() => undefined);
        }}
        onBlur={() => {
          setOpen(false);
          // The comma left for a next person who never came.
          const tidy = value.replace(/[\s,;]+$/, "");
          if (tidy !== value) onChange(tidy);
        }}
        onKeyDown={press}
        onChange={(event) => {
          setAt(0);
          setOpen(true);
          onChange(event.target.value);
        }}
      />
      {found.length > 0 && (
        <ul id={`${id}-people`} role="listbox" aria-label={label} className="mail-people" data-testid="mail-people">
          {found.map((person, index) => (
            <li
              key={person}
              id={`${id}-${index}`}
              role="option"
              aria-selected={index === at}
              data-no-translate
              // Before the click takes the focus out of the field, which would close the list.
              onMouseDown={(event) => {
                event.preventDefault();
                pick(person);
              }}
            >
              <span>{senderName(person)}</span>
              {senderName(person) !== addressOf(person) && <small>{addressOf(person)}</small>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
