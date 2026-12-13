import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const api = vi.hoisted(() => ({
  getMailStyles: vi.fn(), putMailStyle: vi.fn(), getMailThreads: vi.fn(), suggestMailStyle: vi.fn(),
}));
vi.mock("../../api", () => api);
import { MailStyleSettings } from "./MailWriting";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it("uses selected sent examples only and saves the reviewed style for just one audience", async () => {
  api.getMailStyles.mockResolvedValue({ ok: true, styles: {} });
  api.getMailThreads.mockResolvedValue([{ key: "my-thread", subject: "My sample", to: "Nina" }]);
  const suggestion = { tone: "Warm", length: "Brief", greeting: "Hi", signoff: "Best" };
  api.suggestMailStyle.mockResolvedValue({ ok: true, suggestion });
  api.putMailStyle.mockImplementation(async (audience: string, style: object) => ({ ok: true, styles: { [audience]: style } }));
  render(<MailStyleSettings />);
  fireEvent.change(await screen.findByLabelText("Writing style"), { target: { value: "clients" } });
  expect(api.getMailThreads).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Learn from replies I edit and send in this style")).toHaveProperty("checked", false);
  fireEvent.click(screen.getByText("Choose examples from Sent"));
  fireEvent.click(await screen.findByText("My sample"));
  expect(api.getMailThreads).toHaveBeenCalledWith("sent");
  fireEvent.click(screen.getByText(/Suggest preferences/));
  await waitFor(() => expect(screen.getByLabelText("Greeting")).toHaveProperty("value", "Hi"));
  expect(api.suggestMailStyle).toHaveBeenCalledWith(["my-thread"]);
  expect(api.putMailStyle).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("Tone"), { target: { value: "Concise" } });
  fireEvent.click(screen.getByLabelText("Learn from replies I edit and send in this style"));
  fireEvent.click(screen.getByText("Save style"));
  await screen.findByText("Saved.");
  expect(api.putMailStyle).toHaveBeenCalledWith("clients", { ...suggestion, tone: "Concise", learn: true });
  fireEvent.change(screen.getByLabelText("Writing style"), { target: { value: "students" } });
  expect(screen.getByLabelText("Tone")).toHaveProperty("value", "");
  expect(screen.getByLabelText("Learn from replies I edit and send in this style")).toHaveProperty("checked", false);
});
