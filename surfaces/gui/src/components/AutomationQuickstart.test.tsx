/** Quickstart recipes: the research digest needs topics and lands a Monday cron. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AutomationQuickstart } from "./AutomationQuickstart";
import { setLang } from "../i18n";
import { getConnectors, type Connector } from "../api";

vi.mock("../api", () => ({
  getConnectors: vi.fn(async () => []),
  getRecentChannels: vi.fn(async () => []),
}));

// jsdom has no scrollIntoView; the configure card calls it on pick.
Element.prototype.scrollIntoView = vi.fn();

afterEach(() => {
  cleanup();
  vi.mocked(getConnectors).mockResolvedValue([]);
  setLang("en");
});

it("sends a digest through browser Slack only with approval for each message", async () => {
  vi.mocked(getConnectors).mockResolvedValue([
    { name: "slack", title: "Slack", connected: true, mode: "browser" },
    { name: "github", title: "GitHub", connected: true },
  ] as Connector[]);
  const onCreate = vi.fn();
  render(<AutomationQuickstart busy={false} onCreate={onCreate} />);
  fireEvent.click(await screen.findByTestId("qs-template-github"));
  fireEvent.change(await screen.findByPlaceholderText("#general"), { target: { value: "#daily" } });
  expect(screen.queryByTestId("ob-consent")).toBeNull();
  expect(screen.getByText(/ask before sending each message/)).toBeTruthy();
  fireEvent.click(screen.getByTestId("ob-create"));
  expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({
    instructions: expect.stringContaining("#daily using slack_send_message"),
    permissions: [],
  }));
});

describe("AutomationQuickstart — Weekly research digest", () => {
  it("gates Create on topics and builds a Monday-08:00 digest from them", async () => {
    const onCreate = vi.fn();
    render(<AutomationQuickstart busy={false} onCreate={onCreate} />);
    fireEvent.click(await screen.findByTestId("qs-template-research"));
    await waitFor(() => expect(screen.getByTestId("ob-topics")).toBeTruthy());

    const create = screen.getByTestId("ob-create") as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    expect(screen.getByTestId("ob-create-hint").textContent).toContain("topics");

    fireEvent.change(screen.getByTestId("ob-topics"), {
      target: { value: "AI in consumer research; qualitative methods" },
    });
    expect(create.disabled).toBe(false);
    fireEvent.click(create);

    expect(onCreate).toHaveBeenCalledTimes(1);
    const payload = onCreate.mock.calls[0][0];
    expect(payload.title).toBe("Weekly research digest");
    expect(payload.cron).toBe("0 8 * * 1");
    expect(payload.instructions).toContain("AI in consumer research; qualitative methods");
    expect(payload.instructions).toContain("kb_search");
    expect(payload.instructions).toContain("Save it as the session deliverable.");
    expect(payload.permissions).toEqual([]); // read-only recipe → no grant
  });
});

it("switches the preview language without changing a midnight schedule", async () => {
  const onCreate = vi.fn();
  render(<AutomationQuickstart busy={false} onCreate={onCreate} />);
  fireEvent.click(await screen.findByTestId("qs-template-news"));
  fireEvent.change(screen.getByLabelText("Repeat"), { target: { value: "sunday" } });
  fireEvent.change(screen.getByTestId("auto-time"), { target: { value: "00:05" } });
  const preview = screen.getByTestId("schedule-preview");
  act(() => setLang("fr"));
  expect(preview.textContent).toBe("Chaque dimanche à 00:05, heure locale");
  act(() => setLang("zh"));
  expect(preview.textContent).toBe("每周日 00:05, 当地时间");
  fireEvent.click(screen.getByTestId("ob-create"));
  expect(onCreate.mock.calls[0][0].cron).toBe("5 0 * * 0");
});

it("keeps local delivery available when Slack is disconnected", async () => {
  const onCreate = vi.fn();
  render(<AutomationQuickstart busy={false} onCreate={onCreate} />);
  fireEvent.click(await screen.findByTestId("qs-template-research"));
  fireEvent.change(screen.getByLabelText("Topics to follow"), { target: { value: "Digital health" } });
  const create = screen.getByTestId("ob-create") as HTMLButtonElement;
  fireEvent.click(screen.getByLabelText("Deliver to"));
  fireEvent.click(screen.getByRole("option", { name: "Slack direct message" }));
  expect(create.disabled).toBe(true);
  expect(screen.getByTestId("ob-create-hint").textContent).toContain("Connect Slack");
  fireEvent.click(screen.getByLabelText("Deliver to"));
  fireEvent.click(screen.getByRole("option", { name: "In the app" }));
  expect(create.disabled).toBe(false);
  fireEvent.click(create);
  expect(onCreate.mock.calls[0][0].permissions).toEqual([]);
});
