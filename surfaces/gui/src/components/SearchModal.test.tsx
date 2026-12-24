import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SearchModal } from "./SearchModal";

const searchSessions = vi.hoisted(() => vi.fn());
vi.mock("../api", async (original) => ({ ...(await original<object>()), searchSessions }));
afterEach(cleanup);

const chat = (id: string, title: string, more = {}) =>
  ({ session_id: id, title, workspace: "", agent: "cowork", updated_at: "2026-12-24", ...more }) as any;

it("finds a chat by what was said in it, archived chats included, and shows the passage", async () => {
  searchSessions.mockResolvedValue([
    { session_id: "a", snippet: "we agreed on the harbour hotel for May" },
    { session_id: "old", snippet: "the harbour is too noisy" },
  ]);
  const onSelect = vi.fn();
  render(
    <SearchModal
      sessions={[chat("a", "Offsite plans"), chat("b", "Budget"), chat("old", "Venue list", { archived: true })]}
      onSelect={onSelect}
      onClose={() => {}}
    />,
  );
  expect(screen.queryByText("Venue list")).toBeNull();
  fireEvent.change(screen.getByPlaceholderText("Search chats"), { target: { value: "Harbour" } });
  expect(await screen.findByText("Found in messages")).toBeTruthy();
  expect(screen.getAllByText("harbour")).toHaveLength(2);
  expect(screen.getByText("Archived chats")).toBeTruthy();
  expect(screen.queryByText("Budget")).toBeNull();
  fireEvent.keyDown(screen.getByPlaceholderText("Search chats"), { key: "Enter" });
  expect(onSelect).toHaveBeenCalledWith("a", "", "cowork");
});
