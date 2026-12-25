/** The storyboard of THIS automation: when it runs, what it does, where the result goes,
 *  and below it what Mimi works with. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

afterEach(cleanup);
import { AutomationFlow, flowNodes, flowSteps, stepPictures } from "./AutomationFlow";
import type { Automation } from "../api";

const TASK: Automation = {
  id: "task-1",
  title: "Pipeline digest",
  instructions: "Summarize the pipeline",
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
    expect(trigger.title).toBe("Mondays at 09:00");
    expect(agent.title).toBe("Mimi");
    expect(success.title).toBe("Sends the result to Slack");
    expect(failure.title).toBe("If a run fails, it is marked below and in the sidebar.");

    // What it works WITH is not a step that follows, and is named in words: the picture
    // once said "send_message slack:T1/C1" (owner report 2026-12-25).
    const ids = subs.map((s) => s.id);
    expect(ids.slice(0, 2)).toEqual(["model", "folder"]);
    expect(subs.map((s) => s.title)).toContain("Send a message");
    expect(subs.map((s) => s.title)).toContain("Run a command");
    expect(subs.map((s) => s.title + s.sub).join()).not.toMatch(/_|slack:/);
  });

  it("Mimi carries the permission level under the name it has everywhere else", () => {
    // It said "asks before acting" for "Accept edits", which does not ask before edits.
    expect(flowNodes({ ...TASK, mode: "auto" }).agent.sub).toBe("Bypass permissions");
    expect(flowNodes({ ...TASK, mode: "accept_edits" }).agent.sub).toBe("Accept edits");
    expect(flowNodes({ ...TASK, mode: "interactive" }).agent.sub).toBe("Default");
  });

  it("with no delivery it says where the result is kept instead", () => {
    const without = { ...TASK, always_allowed: [] };
    expect(flowNodes({ ...without, notify_on_completion: false }).success.title).toBe("The result waits here under Runs");
    expect(flowNodes({ ...without, notify_on_completion: true }).success.title).toBe("The result waits here under Runs, and you get a note");
  });

  it("names the model that answers the run, without its routing prefix", () => {
    const { subs } = flowNodes({ ...TASK, model: "qualitati:mimi-wolf" });
    const model = subs.find((s) => s.id === "model")!;
    expect(model.title).toBe("mimi-wolf");
    expect(model.title).not.toContain("qualitati:");
  });

  it("falls back to the app default rather than an empty circle", () => {
    const { subs } = flowNodes({ ...TASK, model: null });
    expect(subs.find((s) => s.id === "model")!.title).toBe("default model");
  });

  it("a task's internal __task__ folder shows its parent workspace instead", () => {
    const { subs } = flowNodes({ ...TASK, workspace: "/u/MimiWork/__task__task-abc123" });
    expect(subs.find((s) => s.id === "folder")!.title).toBe("MimiWork");
  });

  it("a paused schedule says so", () => {
    expect(flowNodes({ ...TASK, enabled: false }).trigger.sub).toBe("Paused");
    expect(flowNodes(TASK).trigger.sub).toBe("");
  });

  it("a failed last run is said in the line about failures", () => {
    expect(flowNodes({ ...TASK, last_status: "error" }).failure.title).toBe("The last run failed. It is marked below.");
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
    const first = a.textContent;
    cleanup();
    const { container: b } = render(
      <AutomationFlow
        task={{ ...TASK, always_allowed: [], mode: "auto", model: "qualitati:mimi-wolf", enabled: false }}
      />,
    );
    expect(b.textContent).not.toBe(first);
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

describe("flowSteps — the steps are read off the instructions", () => {
  const same = { ...TASK, always_allowed: [], model: null };

  it("three real automations with identical settings draw three different chains", () => {
    const chains = [NEWS, SCOUT, BLOG].map((instructions) => stepPictures(instructions).join(" → "));
    expect(new Set(chains).size).toBe(3);
    chains.forEach((c) => expect(c.length).toBeGreaterThan(0));
  });

  it("prose is split where a new action starts, and nothing is lost in between", () => {
    const steps = flowSteps(NEWS);
    expect(steps.map((n) => n.title)).toEqual([
      "Search the web for the most important technology and world news from the last 24 hours",
      "Write a concise 5-bullet briefing",
      "Saved as a markdown file",
    ]);
    expect(stepPictures(NEWS)).toEqual(["search", "write", "save"]);
    expect(steps.map((n) => n.id)).toEqual(["step-0", "step-1", "step-2"]);
  });

  it("a numbered list is taken as written, every step in full", () => {
    const steps = flowSteps(SCOUT);
    expect(steps).toHaveLength(6);
    expect(steps[1].title).toBe("For each candidate, open the repository and judge it on substance");
    expect(stepPictures(SCOUT)).toEqual(["search", "read", "check", "compare", "write", "save"]);
  });

  it("a very long list ends in a card that counts the rest", () => {
    const steps = flowSteps(Array.from({ length: 12 }, (_, i) => `${i + 1}. Read file ${i + 1}`).join("\n"));
    expect(steps).toHaveLength(8);
    expect(steps[7].title).toBe("5 more steps");
  });

  it("a script-driven job shows what its scripts are for", () => {
    expect(stepPictures(BLOG)).toEqual(["run", "run", "translate", "check", "publish"]);
    expect(flowSteps(BLOG)[1].title).toBe("Run python3 translate_post.py --limit 3 to prep up to 3 pending posts");
  });

  it("instructions in other languages have steps too", () => {
    // An automation written in Chinese showed no steps at all (2026-12-25).
    const zh = "每周一早上阅读收件箱里的新邮件，整理需要回复的邮件。把摘要发到 Slack。";
    expect(flowSteps(zh).map((n) => n.title)).toEqual(["每周一早上阅读收件箱里的新邮件，整理需要回复的邮件", "把摘要发到 Slack"]);
    expect(stepPictures(zh)).toEqual(["read", "send"]);
    expect(stepPictures("1、搜索最新论文\n2、翻译成英文")).toEqual(["search", "translate"]);
    expect(stepPictures("Cherche les articles récents. Traduis-les en anglais.")).toEqual(["search", "translate"]);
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

describe("AutomationFlow — the pictures", () => {
  it("the clock shows the time it runs and the days it runs on", () => {
    const at = (cron: string) =>
      render(<AutomationFlow task={{ ...TASK, schedule_raw: { kind: "cron", cron, fire_at: null, timezone: "local" } as any }} />);
    const { container } = at("30 15 * * 1-5");
    const hands = [...container.querySelectorAll("[data-hand]")].map((h) => h.getAttribute("transform"));
    expect(hands).toEqual(["rotate(105)", "rotate(180)"]);
    expect(container.querySelectorAll("[data-day='on']")).toHaveLength(5);
    expect(container.querySelectorAll("[data-day='off']")).toHaveLength(2);
  });

  it("a schedule that says more than a time of day claims no days", () => {
    const { container } = render(<AutomationFlow task={{ ...TASK, schedule_raw: { kind: "cron", cron: "*/20 * * * *", fire_at: null, timezone: "local" } as any }} />);
    expect(container.querySelectorAll("[data-day]")).toHaveLength(0);
  });

  it("every part is a real button, so the keyboard reaches it", () => {
    render(<AutomationFlow task={TASK} onNodeClick={() => {}} />);
    for (const id of ["flow-node-trigger", "flow-node-step-0", "flow-node-output", "flow-node-failure", "flow-node-agent", "flow-sub-model"])
      expect(screen.getByTestId(id).tagName).toBe("BUTTON");
  });
});
