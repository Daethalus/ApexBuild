import type { Page } from "@playwright/test";

import type { WorkflowDetail, WorkflowScheduleConfig, WorkflowSummary } from "@apex/protocol/workflows";

import { expect, ids, test } from "./app.ts";
import { fixtures } from "./mock/api.ts";

const path = `/api/workspaces/acme/workflows/${ids.workflow}`;
const { workflow: recorded } = fixtures[path] as { workflow: WorkflowDetail };

/** Serves the recorded workflow with an hourly schedule, and keeps what the editor saves. */
async function serve(page: Page, schedule: Partial<WorkflowScheduleConfig> = {}) {
  const state = {
    workflow: {
      ...recorded,
      trigger: {
        ...recorded.trigger,
        kind: "schedule",
        description: "Every hour",
        nextRunAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      },
      graph: {
        ...recorded.graph,
        nodes: recorded.graph.nodes.map((node) =>
          node.id === "trigger"
            ? { ...node, name: "Schedule trigger", config: { kind: "schedule", everyMinutes: 60, ...schedule } }
            : node
        ),
      },
    } as WorkflowDetail,
  };
  await page.route(`**${path}`, (route) => {
    if (route.request().method() === "PATCH") {
      state.workflow = { ...state.workflow, ...route.request().postDataJSON() };
    }
    return route.fulfill({ json: { workflow: state.workflow } });
  });
  return state;
}

const savedTrigger = ({ workflow }: { workflow: WorkflowDetail }) =>
  workflow.graph.nodes.find(({ id }) => id === "trigger")!.config;

async function openTrigger(page: Page) {
  await page.goto(`/acme/workflows/${ids.workflow}`);
  await page.locator(".react-flow__node", { hasText: "Schedule trigger" }).click();
  await expect(page.getByLabel("Run every")).toBeVisible();
}

async function choose(page: Page, label: string, option: RegExp) {
  await page.getByLabel(label).click();
  await page.getByRole("option", { name: option }).click();
}

test("a schedule blocks or allows parallel runs, and says what a blocked run does", async ({ page }) => {
  const state = await serve(page);
  await openTrigger(page);
  const parallel = page.getByLabel("Parallel runs");
  const blocked = page.getByLabel("If a run is still going");
  const save = page.getByRole("button", { name: "Save", exact: true });

  // Saved before there was a choice: one run at a time, the next one queued. Nothing to save yet.
  await expect(parallel).toContainText("Block");
  await expect(blocked).toContainText("Queue it");
  await expect(save).toBeDisabled();

  await choose(page, "If a run is still going", /^Skip it/);
  await save.click();
  await expect.poll(() => savedTrigger(state)).toEqual({ kind: "schedule", everyMinutes: 60, overlap: "skip" });

  await choose(page, "Parallel runs", /^Allow/);
  await expect(blocked).toHaveCount(0);
  await save.click();
  await expect.poll(() => savedTrigger(state)).toEqual({ kind: "schedule", everyMinutes: 60, overlap: "allow" });

  await choose(page, "Parallel runs", /^Block/);
  await expect(blocked).toContainText("Queue it");
});

test("the editor shows what a schedule was saved with", async ({ page }) => {
  await serve(page, { overlap: "skip" });
  await openTrigger(page);
  await expect(page.getByLabel("If a run is still going")).toContainText("Skip it");
});

test("the list says when a scheduled run waits for the one that is still going", async ({ page }) => {
  const { workflow } = await serve(page);
  const listed: WorkflowSummary = {
    ...workflow,
    trigger: { ...workflow.trigger, nextRunAt: new Date(Date.now() - 60_000).toISOString() },
    lastRun: { ...workflow.lastRun!, status: "running", finishedAt: null },
  };
  await page.route("**/api/workspaces/acme/workflows", (route) => route.fulfill({ json: { workflows: [listed] } }));
  await page.goto("/acme/workflows");
  await expect(page.getByText("Next queued")).toBeVisible();
});
