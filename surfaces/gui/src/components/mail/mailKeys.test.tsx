/** Single keys on the Mail page: when they work, and when a letter is just a letter. */
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useMailKeys } from "./mailKeys";

afterEach(cleanup);

it("works outside a text box, without a modifier and with no dialog open; arrows only in the list", () => {
  const e = vi.fn();
  const ArrowDown = vi.fn();
  function Page({ dialog = false }) {
    useMailKeys({ e, ArrowDown, r: false });
    return (
      <>
        <input data-testid="box" />
        <ul className="mail-list"><li><button data-testid="row">Row</button></li></ul>
        <button data-testid="reader">Reader</button>
        {dialog && <div role="alertdialog" />}
      </>
    );
  }
  const { rerender } = render(<Page />);
  fireEvent.keyDown(screen.getByTestId("reader"), { key: "e" });
  expect(e).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(screen.getByTestId("box"), { key: "e" });
  fireEvent.keyDown(screen.getByTestId("reader"), { key: "e", metaKey: true });
  fireEvent.keyDown(screen.getByTestId("reader"), { key: "r" });
  expect(e).toHaveBeenCalledTimes(1);

  fireEvent.keyDown(screen.getByTestId("reader"), { key: "ArrowDown" });
  expect(ArrowDown).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByTestId("row"), { key: "ArrowDown" });
  expect(ArrowDown).toHaveBeenCalledTimes(1);

  rerender(<Page dialog />);
  fireEvent.keyDown(screen.getByTestId("reader"), { key: "e" });
  expect(e).toHaveBeenCalledTimes(1);
});
