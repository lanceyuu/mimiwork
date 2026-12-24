import { test, expect } from "./fixtures";

// Agents (agent systems): pick a pattern from the gallery, edit the diagram, see it save,
// run it in a chat, and watch the run light up the agents back on the Agents page.

test("a pattern becomes an editable system that saves, runs in a chat and shows its run", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/");
  await page.getByTestId("nav-agents").click();

  // The gallery: nine patterns in the deck's four groups, each with a small picture.
  const gallery = page.getByTestId("agents-gallery");
  for (const group of ["Flow", "Loops", "Capabilities", "Collaboration"]) await expect(gallery).toContainText(group);
  await expect(gallery.locator(".ag-pattern")).toHaveCount(9);
  await expect(page.getByTestId("agent-pattern-reflection").locator(".ag-node")).toHaveCount(2);
  await page.screenshot({ path: testInfo.outputPath("agents-overview.png"), fullPage: true });

  await page.getByTestId("agent-pattern-sequence").click();
  await expect(page.getByTestId("agent-system-title")).toHaveText("Sequence");
  await expect(page.getByTestId("agent-canvas").locator(".ag-node")).toHaveCount(3);
  await expect(page.getByTestId("agents-band")).toContainText("Sequence");
  // Connections are drawn once the nodes are measured.
  await expect(page.locator(".react-flow__edge")).toHaveCount(2);

  // Add a Mimi agent: it opens its settings, saves, and the server's problem is pinned on it.
  const saved = page.waitForRequest((r) => r.method() === "PATCH" && r.url().includes("/v1/agent-systems/"));
  await page.getByTestId("agent-add-agent").click();
  await saved;
  const added = page.getByTestId("agent-node-n4");
  await expect(added.getByTestId("agent-node-problem")).toHaveText("Tell this agent what to do.");
  await expect(page.getByTestId("agent-save-state")).toHaveText("Saved");

  // Fill it in: instructions, a model, high effort, a tool, and a connection from the last step.
  await page.getByTestId("node-name").fill("Check the tone");
  await page.getByTestId("node-instructions").fill("Make sure the reply is warm and short.");
  await page.getByTestId("node-model").selectOption({ index: 1 });
  await page.getByTestId("node-effort").selectOption("high");
  await page.getByTestId("node-tools").getByLabel("Files", { exact: true }).check();
  await expect(added.getByTestId("agent-node-problem")).toHaveCount(0);
  await page.getByTestId("agent-node-draft").click();
  await page.getByTestId("node-connect").selectOption({ label: "Check the tone" });
  await expect(page.locator(".react-flow__edge")).toHaveCount(3);
  await page.getByTestId("agent-node-n4").click();
  await expect(page.getByTestId("node-inspector")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("agents-canvas-inspector.png") });

  // Each choice has a "?" note; the effort one explains the levels, the toolbar one the steps.
  await page.getByTestId("help-effort").click();
  await expect(page.getByRole("note")).toContainText("Low for sorting");
  await page.screenshot({ path: testInfo.outputPath("agents-help-effort.png") });
  await page.keyboard.press("Escape");
  await page.getByTestId("help-guide").click();
  await expect(page.getByRole("note")).toContainText("How to build a team");
  await page.screenshot({ path: testInfo.outputPath("agents-help-guide.png") });
  await page.keyboard.press("Escape");
  await page.getByTestId("help-kinds").click();
  await expect(page.getByRole("note")).toContainText("Lead agent.");
  await page.screenshot({ path: testInfo.outputPath("agents-help-kinds.png") });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("note")).toHaveCount(0);

  // The saved design is what the canvas shows (autosave waits for a pause, so poll).
  const stored = () => page.evaluate(async () => (await (await fetch("/v1/agent-systems")).json()).systems[0]);
  await expect
    .poll(async () => (await stored()).edges.some((e: any) => e.from === "draft" && e.to === "n4" && e.kind === "flow"))
    .toBe(true);
  expect((await stored()).nodes.find((n: any) => n.id === "n4")).toMatchObject({
    name: "Check the tone", effort: "high", tools: ["files"],
  });

  // A coding agent shows its own fields.
  await page.getByTestId("agent-add-coding").click();
  await expect(page.getByTestId("node-agent")).toBeVisible();
  await expect(page.getByTestId("node-folder")).toBeVisible();
  await expect(page.getByTestId("agent-node-n5").getByTestId("agent-node-problem")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("agents-coding-node.png") });
  await page.getByTestId("node-delete").click();
  await expect(page.getByTestId("agent-node-n5")).toHaveCount(0);

  // Run: a chat opens asking Mimi to run it on the input.
  await page.getByTestId("agent-system-run").click();
  await page.getByTestId("agent-run-input").fill("Can I check in after midnight?");
  await page.screenshot({ path: testInfo.outputPath("agents-run-box.png") });
  await page.getByTestId("agent-run-go").click();
  // The chat shows the person's words, not the instruction written for the model.
  await expect(page.getByText(/^Run Sequence\s+Can I check in after midnight\?$/)).toBeVisible();

  // Back on the system: the run's status and each agent's state.
  await page.getByTestId("nav-agents").click();
  await page.locator('[data-testid^="agent-system-card-"]').first().click();
  await expect(page.getByTestId("agent-run-status")).toContainText("Running");
  await expect(page.getByTestId("agent-node-extract")).toHaveAttribute("data-state", "done");
  await expect(page.getByTestId("agent-node-policy")).toHaveAttribute("data-state", "working");
  await page.screenshot({ path: testInfo.outputPath("agents-run-status.png") });
});

test("describing a need opens a conversation under the mimi-agents skill", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("nav-agents").click();
  await page.getByTestId("agents-wish").fill("sort guest emails and let me approve refunds");
  await page.getByTestId("agents-describe-go").click();
  await expect(
    page.getByText("Design a team of agents: sort guest emails and let me approve refunds"),
  ).toBeVisible();
});

test("a blank team grows into a chain without dragging a line, and undo takes a step back", async ({ page }, testInfo) => {
  await page.goto("/");
  await page.getByTestId("nav-agents").click();
  await page.getByTestId("agents-blank").click();
  await page.getByTestId("agent-node-n1").click();
  await page.getByTestId("agent-add-agent").click();
  await page.getByTestId("agent-add-review").click();
  await expect(page.locator(".react-flow__edge")).toHaveCount(2);
  // The agent you are working on stays in view beside its settings.
  const view = page.locator(".ag-flow");
  const inside = async (id: string) => {
    const [a, b] = [await page.getByTestId(id).boundingBox(), await view.boundingBox()];
    return a!.x >= b!.x && a!.x + a!.width <= b!.x + b!.width;
  };
  await expect.poll(() => inside("agent-node-n3")).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("agents-blank-chain.png") });
  await page.getByTestId("agent-undo").click();
  await expect(page.locator(".ag-node")).toHaveCount(2);
  await page.getByTestId("agent-redo").click();
  await expect(page.locator(".react-flow__edge")).toHaveCount(2);
  await page.getByTestId("agent-node-n2").click();
  await page.keyboard.press("Escape");
  await page.getByTestId("agent-system-improve").click();
  await page.getByTestId("agent-change-text").fill("Add a price check.");
  await page.getByTestId("agent-change-go").click();
  await expect(page.getByText("Change New team: Add a price check.")).toBeVisible();
});

test("a system can be duplicated and deleted from its page", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("nav-agents").click();
  await page.getByTestId("agent-pattern-routing").click();
  await expect(page.getByTestId("agent-system-title")).toHaveText("Routing");
  await page.getByTestId("agent-system-duplicate").click();
  await expect(page.getByTestId("agent-system-title")).toHaveText("Routing (copy)");
  await page.getByTestId("agent-system-delete").click();
  await page.getByTestId("confirm-accept").click();
  await expect(page.getByTestId("agents-gallery")).toBeVisible();
  await expect(page.locator('[data-testid^="agent-system-card-"]')).toHaveCount(1);
});

// Owner, 2026-11-19: "when i click on the link to agent, it does not redirected to a agent".
test("a link to an agent system in a chat reply opens that system in Agents", async ({ page }, testInfo) => {
  await page.goto("/");
  const id = await page.evaluate(async () => {
    const saved = await fetch("/v1/agent-systems", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Stock debate", nodes: [{ id: "a", name: "Analyst", kind: "agent", role: "Weigh the evidence.", model: "", tools: [], effort: "", position: { x: 0, y: 0 } }], edges: [] }),
    });
    return (await saved.json()).system.id as string;
  });
  const box = page.getByPlaceholder(/Ask Mimi/);
  await expect(box).toBeVisible();
  await box.fill(`[Open the saved debate system in Agents](mimiwork://agents/${id})`);
  await page.getByRole("button", { name: "Send" }).click();
  const link = page.getByTestId("agent-link").last();
  await expect(link).toHaveText("Open the saved debate system in Agents");
  await page.screenshot({ path: testInfo.outputPath("agent-link-in-chat.png") });
  await link.click();
  await expect(page.getByTestId("agent-system-run")).toBeVisible();
  await expect(page.getByText("Stock debate").first()).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("agent-link-opened.png") });

  // A link to a system that has since been deleted lands on the list, not on an error.
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("coworker:open-agent-system", { detail: { id: "sys-gone" } })));
  await expect(page.getByTestId("agents-gallery")).toBeVisible();
});

test("examples are editable and a failed save can be retried before running or copying", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("nav-agents").click();
  await page.getByRole("button", { name: "Summarize interviews" }).click();
  await expect(page.getByTestId("agents-wish")).toHaveValue(/Word report/);
  const search = page.getByRole("searchbox", { name: "Search agents" });
  await search.fill("nonsense");
  await expect(page.getByText(/No matching teams/)).toBeVisible();
  await search.press("Escape");
  await search.fill("seq flow");
  await expect(page.locator(".ag-pattern")).toHaveCount(1);
  await page.getByTestId("agent-pattern-sequence").click();
  let attempts = 0;
  await page.route("**/v1/agent-systems/as-*", (route) => {
    if (route.request().method() === "PATCH" && ++attempts === 1) return route.fulfill({ json: { ok: false } });
    return route.fallback();
  });
  await page.getByTestId("agent-system-run").click();
  await page.getByTestId("agent-run-input").fill("Help me");
  await page.getByTestId("agent-node-draft").click();
  await page.getByTestId("node-name").fill("Final review");
  await expect(page.getByTestId("agent-run-go")).toBeDisabled();
  await expect(page.getByTestId("agent-system-duplicate")).toBeDisabled();
  await expect(page.getByTestId("agent-save-state")).toContainText("Save failed");
  await page.getByTestId("agent-run-input").press("Control+Enter");
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByTestId("agent-run-go")).toBeEnabled();
  await page.getByTestId("agent-system-duplicate").click();
  await expect(page.getByTestId("agent-system-title")).toHaveText("Sequence (copy)");
  await expect(page.getByTestId("agent-node-draft")).toContainText("Final review");
  expect(attempts).toBe(2);
});

test("a narrow window shows partial results and reuses an input without running it", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 790, height: 610 });
  await page.route("**/v1/agent-systems/*/runs", (route) => route.fulfill({ json: { runs: [
    { run_id: "r1", status: "failed", input: "Late check-in?", notes: ["Policy check unavailable."],
      node_states: { extract: "done", policy: "failed", draft: "queued" }, outputs: { extract: "Arrival after midnight" } },
    { run_id: "r2", status: "done", input: "Earlier request", result: "Booking confirmed", node_states: { draft: "done" } },
  ] } }));
  await page.goto("/");
  await page.getByRole("button", { name: "Show sidebar" }).click();
  await page.getByTestId("nav-agents").click();
  await page.getByTestId("agent-pattern-sequence").click();
  await page.getByRole("button", { name: /Run history/ }).click();
  await expect(page.getByText("Policy check unavailable.")).toBeVisible();
  await page.locator(".ag-past-node summary").first().click();
  await expect(page.getByText("Arrival after midnight")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("agents-history.png") });
  await page.locator("summary", { hasText: "Finished" }).click();
  await expect(page.getByText(/Booking confirmed/)).toBeVisible();
  await page.getByRole("button", { name: "Use this input" }).last().click();
  await expect(page.getByTestId("agent-run-input")).toHaveValue("Earlier request");
  const area = page.getByTestId("agent-system-page");
  expect(await area.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
});

test("the pattern gallery stays readable and expands without creating a team", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/");
  await page.getByTestId("nav-agents").click();
  const pattern = page.getByTestId("agent-pattern-parallel");
  await pattern.scrollIntoViewIfNeeded();
  await expect(pattern.locator(".ag-node")).toHaveCount(5);
  await expect.poll(async () => (await pattern.locator(".ag-node").first().boundingBox())?.width).toBeGreaterThan(135);
  await pattern.locator("..").screenshot({ path: testInfo.outputPath("parallel.png") });
  await page.getByRole("button", { name: "Enlarge Parallel work" }).click();
  const enlarged = page.getByRole("dialog", { name: "Parallel work" });
  await expect(enlarged).toBeVisible();
  await expect.poll(async () => (await enlarged.locator(".ag-node").first().boundingBox())?.width).toBeGreaterThan(215);
  await enlarged.screenshot({path: testInfo.outputPath("expanded.png")});
  await page.keyboard.press("Escape");
  await expect(enlarged).not.toBeVisible();
  for (const [id, label] of [["reflection", "revise, up to 3 times"], ["human_review", "revise"]]) {
    const diagram = page.getByTestId(`agent-pattern-${id}`);
    const loop = diagram.locator(".ag-edge-loop .react-flow__edge-text");
    await expect(loop).toHaveText(label);
    await expect.poll(() => diagram.evaluate((el) => {
      const label = el.querySelector(".ag-edge-loop .react-flow__edge-text")!.getBoundingClientRect();
      const nodes = [...el.querySelectorAll(".ag-node")];
      return label.bottom < el.getBoundingClientRect().bottom &&
        nodes.every((node) => node.getBoundingClientRect().bottom < label.top);
    })).toBe(true);
  }
  await page.setViewportSize({width: 860, height: 740});
  await expect(pattern).toBeVisible();
  await expect.poll(async () => pattern.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await expect(page.getByTestId("agent-system-title")).toHaveCount(0);
});
