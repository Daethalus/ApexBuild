import type { SessionDetail } from "@apex/protocol/sessions";
import type { SessionCi } from "@apex/protocol/git";

import { expect, ids, test } from "./app.ts";
import { fixtures } from "./mock/api.ts";

const SHA = "4f1c2ab09d7e6b3f5a8c1d2e3f405162738495a6";
const url = (id: number) => `https://github.com/acme/payments/actions/runs/${id}`;
const { session } = fixtures[`/api/sessions/${ids.chat}`] as { session: SessionDetail };

/** The session, with what GitHub Actions says about its repository's commit. */
const withCi = (ci: SessionCi, autoMerge: Partial<SessionDetail["repositories"][number]["autoMerge"]> | null) => ({
  ...session,
  repositories: session.repositories.map((repository) => ({
    ...repository,
    ci,
    autoMerge: autoMerge && {
      into: "main", sha: null, error: null, at: "2026-12-28T12:00:00.000Z", attempts: 0, conflictSubagentId: null, claim: null,
      ...autoMerge,
    },
  })),
});

test("waiting for GitHub Actions is a setting next to automatic merge", async ({ page }) => {
  const patches: unknown[] = [];
  let { workspaces } = fixtures["/api/workspaces"] as { workspaces: { slug: string }[] };
  await page.route("**/api/workspaces", (route) => route.fulfill({ json: { workspaces } }));
  await page.route("**/api/workspaces/acme", (route) => {
    const patch = route.request().postDataJSON();
    patches.push(patch);
    workspaces = workspaces.map((workspace) => (workspace.slug === "acme" ? { ...workspace, ...patch } : workspace));
    return route.fulfill({ json: { workspace: workspaces.find(({ slug }) => slug === "acme") } });
  });
  await page.goto("/acme/settings/repositories");
  const merge = page.getByRole("checkbox", { name: /Merge finished work into the default branch/ });
  const wait = page.getByRole("checkbox", { name: /Wait for GitHub Actions before merging/ });
  await expect(wait).not.toBeChecked();
  await wait.click();
  await expect(wait).toBeChecked();
  await expect(merge).not.toBeChecked();
  expect(patches).toEqual([{ waitForCi: true }]);
});

test("a session shows how the workflows on its commit go", async ({ page }) => {
  let shown = withCi(
    {
      state: "waiting", sha: SHA, error: null,
      runs: [{ name: "Lint", status: "passed", url: url(1) }, { name: "Tests", status: "running", url: url(2) }],
    },
    { state: "pending" }
  );
  await page.route(`**/api/sessions/${ids.chat}`, (route) => route.fulfill({ json: { session: shown } }));
  await page.goto(`/sessions/${ids.chat}`);
  await expect(page.getByText("GitHub Actions on 4f1c2ab")).toBeVisible();
  await expect(page.getByRole("link", { name: "Tests", exact: true })).toHaveAttribute("href", url(2));
  await expect(page.getByText("Merges into main when GitHub Actions passes.")).toBeVisible();

  // No workflow runs on this branch: there is nothing to say.
  shown = withCi({ state: "passed", sha: SHA, error: null, runs: [] }, null);
  await page.reload();
  await expect(page.getByText("apex/0fbfb0b6").first()).toBeVisible();
  await expect(page.getByText(/GitHub Actions on/)).toHaveCount(0);
});

test("a failed workflow shows in the conversation, with what the manager received", async ({ page }) => {
  const messages: SessionDetail["messages"] = [
    ...session.messages,
    {
      id: "msg-ci", role: "user", kind: "ci-failure", sentAt: "2026-12-28T12:00:00.000Z",
      versions: ["[ApexBuild] GitHub Actions failed on what you pushed.\nAssertionError: expected 3, got 4"],
      ci: {
        failures: [{ repository: "payments", branch: "apex/0fbfb0b6", sha: SHA, workflow: "Tests", url: url(2), jobs: ["unit", "e2e"] }],
        continued: false,
        note: "Paused after 10 automatic continuations. Reply to continue.",
      },
    },
  ];
  const failed = withCi(
    { state: "failed", sha: SHA, error: null, runs: [{ name: "Tests", status: "failed", url: url(2) }] },
    { state: "blocked", error: "GitHub Actions failed on 4f1c2ab: Tests. It merges once a new push, or a re-run on GitHub, passes." }
  );
  await page.route(`**/api/sessions/${ids.chat}`, (route) =>
    route.fulfill({ json: { session: { ...failed, messages } } })
  );
  await page.goto(`/sessions/${ids.chat}`);
  const log = page.getByRole("log");
  await expect(log.getByText("A GitHub Actions workflow failed")).toBeVisible();
  await expect(log.getByRole("link", { name: "Tests" })).toHaveAttribute("href", url(2));
  await expect(log.getByText("unit, e2e")).toBeVisible();
  await expect(log.getByText("Needs a reply")).toBeVisible();
  await expect(log.getByText(/Paused after 10/)).toBeVisible();
  await expect(log.getByText(/expected 3, got 4/)).toBeHidden();
  await log.getByText("What the manager received").last().click();
  await expect(log.getByText(/expected 3, got 4/)).toBeVisible();
});
