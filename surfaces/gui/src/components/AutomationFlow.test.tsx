/** The automation flow: an n8n-shaped diagram of THIS automation — the chain of what
 *  happens, and, hanging below it, what the agent is made of. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

afterEach(cleanup);
import { AutomationFlow, flowNodes, flowSteps } from "./AutomationFlow";
import type { Automation } from "../api";

const TASK: Automation = {
  id: "task-1",
  title: "Pipeline digest",
  instructions: "summarize the pipeline",
  schedule: "Mondays at 09:00",
  workspace: "/u/projects/sales",
  agent: "cowork",
  enabled: true,
  next_run: null,
  last_run: null,
  last_status: null,
  run_count: 0,
  notify_on_completion: true,
  always_allowed: [
    { entry: "e1", tool: "send_message", target: "slack:C9" },
    { entry: "e2", tool: "run_shell", target: null },
  ],
};

describe("flowNodes — the diagram describes THIS automation", () => {
  it("splits the main chain from what the agent is made of", () => {
    const { trigger, agent, subs, success, failure } = flowNodes(TASK);

    // The chain: when it runs, who runs it, and the two ways it ends.
    expect(trigger.sub).toBe("Mondays at 09:00");
    expect(agent.title).toBe("MimiWork");
    expect(success.title).toBe("Delivered");
    expect(failure.title).toBe("If it fails");

    // The sub-nodes are what it is BUILT from, not steps that follow — n8n draws these
    // below on dashed wires, and conflating the two is what made every automation's
    // diagram look the same.
    const ids = subs.map((s) => s.id);
    expect(ids.slice(0, 2)).toEqual(["model", "folder"]);
    expect(subs.map((s) => s.title)).toContain("send_message");
    expect(subs.map((s) => s.title)).toContain("run_shell");
  });

  it("the agent node says what it may do without asking", () => {
    // It used to say "Approval-gated" whatever the mode was — the diagram stating the
    // opposite of the truth for an automation set to Full access (owner-hit 2026-08-31).
    expect(flowNodes({ ...TASK, mode: "auto" }).agent.sub).toBe("runs unattended");
    expect(flowNodes({ ...TASK, mode: "plan" }).agent.sub).toBe("proposes only");
    expect(flowNodes({ ...TASK, mode: "interactive" }).agent.sub).toBe("asks before acting");
  });

  it("a send grant means the result is DELIVERED, and says where", () => {
    const { success } = flowNodes(TASK);
    expect(success.sub).toContain("slack:C9");
  });

  it("with no delivery it says where the result is kept instead", () => {
    const { success } = flowNodes({ ...TASK, always_allowed: [], notify_on_completion: false });
    expect(success.title).toBe("Saved");
    expect(success.sub).toBe("kept in Automations");
  });

  it("names the model that answers the run, without its routing prefix", () => {
    const { subs } = flowNodes({ ...TASK, model: "qualitati:mimi-wolf" });
    const model = subs.find((s) => s.id === "model")!;
    expect(model.title).toBe("mimi-wolf");
    expect(model.title).not.toContain("qualitati:");
  });

  it("falls back to the app default rather than an empty circle", () => {
    const { subs } = flowNodes({ ...TASK, model: null });
    expect(subs.find((s) => s.id === "model")!.title).toBe("App default");
  });

  it("a task's internal __task__ folder shows its parent workspace instead", () => {
    const { subs } = flowNodes({ ...TASK, workspace: "/u/MimiWork/__task__task-abc123" });
    expect(subs.find((s) => s.id === "folder")!.title).toBe("MimiWork");
  });

  it("a paused schedule is visibly muted", () => {
    const { trigger } = flowNodes({ ...TASK, enabled: false });
    expect(trigger.title).toContain("paused");
    expect(trigger.tone).toBe("muted");
  });

  it("a failed last run tints the failure branch", () => {
    expect(flowNodes({ ...TASK, last_status: "error" }).failure.tone).toBe("danger");
    expect(flowNodes({ ...TASK, last_status: "ok" }).failure.tone).toBe("muted");
  });

  it("an automation with no grants still draws both outcomes", () => {
    // Every generic flow diagram leaves the failure half out; a run that can only be
    // shown succeeding has never met a real automation.
    const { subs, success, failure } = flowNodes({ ...TASK, always_allowed: [] });
    expect(subs).toHaveLength(2); // model + folder, nothing else claimed
    expect(success).toBeTruthy();
    expect(failure).toBeTruthy();
  });
});

describe("AutomationFlow — rendering", () => {
  it("draws the chain, both outcomes and every capability", () => {
    render(<AutomationFlow task={TASK} />);
    expect(screen.getByTestId("automation-flow")).toBeTruthy();
    for (const id of ["trigger", "agent", "output", "failure"]) {
      expect(screen.getByTestId(`flow-node-${id}`)).toBeTruthy();
    }
    for (const id of ["model", "folder", "grant-0", "grant-1"]) {
      expect(screen.getByTestId(`flow-sub-${id}`)).toBeTruthy();
    }
  });

  it("two different automations do not draw the same picture", () => {
    // The complaint that started this: the diagram looked identical whatever the
    // automation did.
    const { container: a } = render(<AutomationFlow task={TASK} />);
    const first = a.querySelector("svg")!.textContent;
    cleanup();
    const { container: b } = render(
      <AutomationFlow
        task={{ ...TASK, always_allowed: [], mode: "auto", model: "qualitati:mimi-wolf", enabled: false }}
      />,
    );
    expect(b.querySelector("svg")!.textContent).not.toBe(first);
  });

  it("nodes are clickable when the caller wants them to be", () => {
    const onNodeClick = vi.fn();
    render(<AutomationFlow task={TASK} onNodeClick={onNodeClick} />);
    fireEvent.click(screen.getByTestId("flow-node-agent"));
    expect(onNodeClick).toHaveBeenCalledWith("agent");
    fireEvent.click(screen.getByTestId("flow-sub-model"));
    expect(onNodeClick).toHaveBeenCalledWith("model");
  });
});


// The owner's three real automations, verbatim (2026-09-02). Same agent, model, folder
// and grants — they drew ONE picture, because instructions were never read.
const NEWS =
  "Search the web for the most important technology and world news from the last 24 hours and " +
  "write a concise 5-bullet briefing, saved as a markdown file.";
const SCOUT =
  "Scout for new skills worth adding to my MimiWork, and prepare them for my review.\n\n" +
  "1. Search the web for Claude/agent skills published or trending in the LAST 7 DAYS.\n" +
  "2. For each candidate, open the repository and judge it on substance.\n" +
  "3. CHECK THE LICENSE before recommending anything.\n" +
  "4. Compare against the skills I already have.\n" +
  "5. Write a report saved as the deliverable.\n" +
  "6. For the single best MIT/Apache-licensed pick, ALSO save a ready-to-review copy.";
const BLOG =
  "Run the blog translation and publishing job for gaiforresearch.com. In short: run " +
  "`python3 translate_post.py --limit 3` to prep up to 3 pending posts, translate each source " +
  "file into Simplified Chinese and Norwegian, self-review translations against the source, run " +
  "`python3 post_drafts_to_wix.py --publish` to publish the translated posts to Wix.";

describe("flowSteps — the chain is read off the instructions", () => {
  const same = { ...TASK, always_allowed: [], model: null };

  it("three real automations with identical settings draw three different chains", () => {
    const chains = [NEWS, SCOUT, BLOG].map((instructions) =>
      flowNodes({ ...same, instructions }).steps.map((n) => `${n.icon} ${n.title}`).join(" → "),
    );
    expect(new Set(chains).size).toBe(3);
    chains.forEach((c) => expect(c.length).toBeGreaterThan(0));
  });

  it("prose is split on its clauses and only clauses that DO something survive", () => {
    const steps = flowSteps(NEWS);
    expect(steps.map((n) => n.icon)).toEqual(["search", "pencil", "file"]);
    expect(steps[0].title).toBe("Search the web");
    expect(steps.map((n) => n.id)).toEqual(["step-0", "step-1", "step-2"]);
  });

  it("a numbered list is taken as written, capped with a 'more' node", () => {
    const steps = flowSteps(SCOUT);
    expect(steps).toHaveLength(5);
    expect(steps[0].icon).toBe("search");
    expect(steps[2].icon).toBe("check"); // CHECK THE LICENSE
    expect(steps[4].title).toBe("2 more steps");
  });

  it("a script-driven job shows its runs, translation and publish", () => {
    const icons = flowSteps(BLOG).map((n) => n.icon);
    expect(icons).toContain("terminal");
    expect(icons).toContain("globe");
    expect(icons).toContain("upload");
  });

  it("no instructions means no steps — the chain is what it was", () => {
    expect(flowSteps("")).toEqual([]);
    expect(flowSteps(undefined)).toEqual([]);
    expect(flowNodes({ ...same, instructions: "" }).steps).toEqual([]);
  });

  it("renders every step on the main line between the agent and the outcomes", () => {
    render(<AutomationFlow task={{ ...same, instructions: NEWS }} />);
    for (const id of ["trigger", "agent", "step-0", "step-1", "step-2", "output", "failure"]) {
      expect(screen.getByTestId(`flow-node-${id}`)).toBeTruthy();
    }
  });
});

describe("AutomationFlow — the picture can be moved (owner ask 2026-09-02)", () => {
  // jsdom has no PointerEvent: without this, fireEvent.pointerDown carries no button
  // or coordinates and the gesture never starts.
  if (!("PointerEvent" in window)) (window as any).PointerEvent = MouseEvent;

  const canvas = () => screen.getByTestId("flow-canvas").getAttribute("transform")!;

  it("zoom buttons scale the picture and reset brings it back", () => {
    render(<AutomationFlow task={TASK} />);
    expect(canvas()).toBe("translate(0 0) scale(1)");
    fireEvent.click(screen.getByLabelText("Zoom in"));
    expect(canvas()).toContain("scale(1.25)");
    fireEvent.click(screen.getByTestId("flow-reset"));
    expect(canvas()).toBe("translate(0 0) scale(1)");
  });

  it("dragging a node moves it, and the click that ends the drag is not a comment", () => {
    const onNodeClick = vi.fn();
    render(<AutomationFlow task={TASK} onNodeClick={onNodeClick} />);
    const node = screen.getByTestId("flow-node-agent");
    const before = node.getAttribute("transform");
    const svg = node.closest("svg")!;
    fireEvent.pointerDown(node, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(svg, { clientX: 60, clientY: 40 });
    fireEvent.pointerUp(svg);
    expect(node.getAttribute("transform")).not.toBe(before);
    fireEvent.click(node);
    expect(onNodeClick).not.toHaveBeenCalled();
    // The next click, with no drag before it, is a real click.
    fireEvent.click(node);
    expect(onNodeClick).toHaveBeenCalledWith("agent");
  });

  it("dragging the background pans instead of moving a node", () => {
    render(<AutomationFlow task={TASK} />);
    const svg = screen.getByTestId("automation-flow").querySelector("svg")!;
    fireEvent.pointerDown(svg, { button: 0, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(svg, { clientX: 30, clientY: 20 });
    fireEvent.pointerUp(svg);
    expect(canvas()).not.toBe("translate(0 0) scale(1)");
    expect(canvas()).toContain("scale(1)");
  });
});
