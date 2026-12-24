/** The Agents section: describe a need, start from a pattern, open and run a system. */
import "./flowTestEnv";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

afterEach(cleanup);

const NODE = {
  id: "draft", kind: "agent", name: "Draft the reply", instructions: "Write.", model: "", effort: "", tools: [],
  agent: "", folder: "", position: { x: 0, y: 0 },
};
const SYSTEM = {
  id: "as-1", title: "Reply desk", description: "Drafts replies.", pattern: "sequence", nodes: [NODE], edges: [],
  entry: "draft", builder_session: "", created_at: 1, updated_at: 1,
};
const PATTERN = (pattern: string, group: string, title: string) => ({
  pattern, group, title, summary: `${title} summary`, when: "Always.",
  system: { title, description: "", pattern, nodes: [{ ...NODE, id: pattern }], edges: [], entry: pattern },
});

const api = vi.hoisted(() => ({
  systems: [] as unknown[],
  createAgentSystem: vi.fn(),
  updateAgentSystem: vi.fn(),
  getAgentSystemRuns: vi.fn(async () => [] as unknown[]),
}));

vi.mock("../../api", () => ({
  AGENT_TOOLS: [{ id: "files", label: "Files" }],
  getAgentSystems: async () => api.systems,
  getAgentSystemPatterns: async () => [
    PATTERN("sequence", "Flow", "Sequence"),
    PATTERN("reflection", "Loops", "Reflection"),
    PATTERN("human_review", "Collaboration", "Human review"),
  ],
  getAgentSystem: async (id: string) => id === "as-1" ? { ok: true, system: SYSTEM, problems: [] } : { ok: false },
  createAgentSystem: api.createAgentSystem,
  updateAgentSystem: api.updateAgentSystem,
  deleteAgentSystem: vi.fn(async () => ({ ok: true })),
  exportAgentSystem: vi.fn(async () => ({ ok: true, path: "/Users/x/Downloads/system.json" })),
  getAgentSystemRuns: api.getAgentSystemRuns,
  announceAgentSystemsChanged: vi.fn(),
  getSettings: async () => ({ models: ["qualitati:mimi-hound"], model: "qualitati:mimi-hound", model_labels: {} }),
  getCodingAgents: async () => [],
}));

const chooseFolder = vi.hoisted(() => vi.fn());
vi.mock("../../tauri", () => ({ chooseFolder }));

import { AgentsView } from "./AgentsView";

describe("AgentsView", () => {
  it("describing a need becomes a design request for Mimi", async () => {
    const onBuild = vi.fn();
    render(<AgentsView onBuild={onBuild} />);
    fireEvent.change(screen.getByTestId("agents-wish"), { target: { value: "answer guest emails" } });
    fireEvent.click(screen.getByTestId("agents-describe-go"));
    expect(onBuild).toHaveBeenCalledWith("Design an agent system for me: answer guest emails",
      { display: "Design a team of agents: answer guest emails" });
  });

  it("the pattern gallery is grouped the way the deck groups them, each with a picture", async () => {
    render(<AgentsView onBuild={vi.fn()} />);
    const gallery = await screen.findByTestId("agents-gallery");
    const groups = [...gallery.querySelectorAll(".apps-gallery-cat")].map((g) => g.textContent);
    expect(groups).toEqual(["Flow", "Loops", "Collaboration"]);
    expect(screen.getByTestId("agent-pattern-reflection").querySelector(".ag-mini")).toBeTruthy();
  });

  it("picking a pattern saves it as a new system and opens it", async () => {
    api.createAgentSystem.mockResolvedValueOnce({ ok: true, system: SYSTEM, problems: [] });
    render(<AgentsView onBuild={vi.fn()} />);
    fireEvent.click(await screen.findByTestId("agent-pattern-sequence"));
    await waitFor(() => expect(api.createAgentSystem).toHaveBeenCalledWith(expect.objectContaining({ pattern: "sequence" })));
    expect(await screen.findByTestId("agent-system-page")).toBeTruthy();
    expect(await screen.findByTestId("agent-canvas")).toBeTruthy();
  });

  it("running a system opens a chat that asks Mimi to run it on the input", async () => {
    const onBuild = vi.fn();
    render(<AgentsView onBuild={onBuild} initialOpenId="as-1" />);
    fireEvent.click(await screen.findByTestId("agent-system-run"));
    fireEvent.change(screen.getByTestId("agent-run-input"), { target: { value: "Can I check in late?" } });
    fireEvent.click(screen.getByTestId("agent-run-go"));
    expect(onBuild.mock.calls[0][0]).toContain('Run the agent system "Reply desk" (id as-1) with run_agent_system');
    expect(onBuild.mock.calls[0][0]).toContain("Can I check in late?");
    // The person reads their own words, and the press is the approval for this team.
    expect(onBuild.mock.calls[0][1]).toEqual({ display: "Run Reply desk\n\nCan I check in late?", runSystem: "as-1" });
  });

  it("asks Mimi for a change in words, and shows only those words in the chat", async () => {
    const onBuild = vi.fn();
    render(<AgentsView onBuild={onBuild} initialOpenId="as-1" />);
    fireEvent.click(await screen.findByTestId("agent-system-improve"));
    fireEvent.change(screen.getByTestId("agent-change-text"), { target: { value: "Check every price first." } });
    fireEvent.click(screen.getByTestId("agent-change-go"));
    expect(onBuild).toHaveBeenCalledWith('Change the agent system "Reply desk" (id as-1): Check every price first.',
      { display: "Change Reply desk: Check every price first." });
  });

  it("gives the team a description on the page, and Escape leaves it alone", async () => {
    api.updateAgentSystem.mockClear();
    api.updateAgentSystem.mockResolvedValueOnce({ ok: true, system: SYSTEM, problems: [] });
    render(<AgentsView onBuild={vi.fn()} initialOpenId="as-1" />);
    fireEvent.click(await screen.findByTestId("agent-system-description"));
    fireEvent.keyDown(screen.getByLabelText("Description"), { key: "Escape" });
    expect(api.updateAgentSystem).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("agent-system-description"));
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Answers guests." } });
    fireEvent.blur(screen.getByLabelText("Description"));
    await waitFor(() => expect(api.updateAgentSystem).toHaveBeenCalledWith("as-1", { description: "Answers guests." }));
  });

  it("a run can work in a chosen folder, and says so when that folder cannot be opened", async () => {
    const onBuild = vi.fn(async () => false);
    chooseFolder.mockResolvedValueOnce("/Users/x/Interviews");
    render(<AgentsView onBuild={onBuild} initialOpenId="as-1" />);
    fireEvent.click(await screen.findByTestId("agent-system-run"));
    fireEvent.change(screen.getByTestId("agent-run-input"), { target: { value: "Find the themes." } });
    fireEvent.click(screen.getByTestId("agent-run-choose-folder"));
    expect((await screen.findByTestId("agent-run-folder")).textContent).toContain("Interviews");
    fireEvent.click(screen.getByTestId("agent-run-go"));
    expect(await screen.findByText("That folder could not be opened. Choose another one.")).toBeTruthy();
    expect(onBuild).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ folder: "/Users/x/Interviews" }));
    expect((screen.getByTestId("agent-run-input") as HTMLTextAreaElement).value).toBe("Find the themes.");
  });

  it("starts a blank team with one agent to fill in", async () => {
    api.createAgentSystem.mockResolvedValueOnce({ ok: true, system: SYSTEM, problems: [] });
    render(<AgentsView onBuild={vi.fn()} />);
    fireEvent.click(await screen.findByTestId("agents-blank"));
    expect(await screen.findByTestId("agent-canvas")).toBeTruthy();
    expect(api.createAgentSystem).toHaveBeenLastCalledWith(expect.objectContaining({ title: "New team", entry: "n1" }));
  });

  it("opens a design saved with Export, and says what to choose when the file is something else", async () => {
    const pick = (text: string, name: string) => fireEvent.change(screen.getByTestId("agents-import-file"),
      { target: { files: [new File([text], name, { type: "application/json" })] } });
    api.createAgentSystem.mockClear();
    api.createAgentSystem.mockResolvedValueOnce({ ok: true, system: SYSTEM, problems: [] });
    render(<AgentsView onBuild={vi.fn()} />);
    pick('{"name": "package"}', "package.json");
    expect(await screen.findByText(/package\.json is not an agent design/)).toBeTruthy();
    expect(api.createAgentSystem).not.toHaveBeenCalled();
    pick(JSON.stringify(SYSTEM), "system.json");
    expect(await screen.findByTestId("agent-system-page")).toBeTruthy();
    // Nothing of the old copy's identity comes along.
    expect(api.createAgentSystem.mock.calls[0][0]).not.toHaveProperty("id");
  });

  it("a team that is gone goes back to the list and says so", async () => {
    render(<AgentsView onBuild={vi.fn()} initialOpenId="as-gone" />);
    expect(await screen.findByText(/That team could not be opened/)).toBeTruthy();
    expect(await screen.findByTestId("agents-gallery")).toBeTruthy();
  });

  it("the newest run's status and agent states show on the page", async () => {
    api.getAgentSystemRuns.mockResolvedValue([
      { run_id: "run-0000abcd", system_id: "as-1", status: "working", node_states: { draft: "working" } },
      { run_id: "run-0000aaaa", system_id: "as-1", status: "done", node_states: { draft: "done" } },
    ]);
    render(<AgentsView onBuild={vi.fn()} initialOpenId="as-1" />);
    expect((await screen.findByTestId("agent-run-status")).textContent).toContain("Running");
    await waitFor(() => expect(screen.getByTestId("agent-node-draft").getAttribute("data-state")).toBe("working"));
    api.getAgentSystemRuns.mockResolvedValue([]);
  });

  it("a run leads back to the chat it happened in", async () => {
    api.getAgentSystemRuns.mockResolvedValue([
      { run_id: "run-1", system_id: "as-1", status: "working", node_states: { draft: "waiting_for_person" }, session_id: "chat-1" },
    ]);
    const onOpenChat = vi.fn();
    render(<AgentsView onBuild={vi.fn()} onOpenChat={onOpenChat} initialOpenId="as-1" />);
    fireEvent.click(await screen.findByTestId("agent-run-chat"));
    expect(onOpenChat).toHaveBeenCalledWith("chat-1");
    api.getAgentSystemRuns.mockResolvedValue([]);
  });

  it("export says where the file went", async () => {
    render(<AgentsView onBuild={vi.fn()} initialOpenId="as-1" />);
    fireEvent.click(await screen.findByTestId("agent-system-export"));
    expect(await screen.findByText("Saved to /Users/x/Downloads/system.json.")).toBeTruthy();
  });
});
