import { expect, ids, openWorkspace, pathOf, test } from "./app.ts";
import { fixtures } from "./mock/api.ts";

// What each page's tab says: routes.spec.ts.

test("a hidden page never names the tab, and does again when it is shown", async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**/api/sessions/${ids.archived}`, async (route) => {
    await held;
    await route.fallback();
  });
  await page.goto("/tasks");
  await expect(page).toHaveTitle("Tasks · ApexBuild");
  await page.evaluate((path) => {
    history.pushState(null, "", path);
    dispatchEvent(new PopStateEvent("popstate"));
  }, `/sessions/${ids.archived}`);
  // Not in the sidebar's list, so nothing says its title yet.
  await expect(page).toHaveTitle("Session · ApexBuild");
  const titles = await page.evaluateHandle(() => {
    const seen: string[] = [];
    new MutationObserver(() => seen.push(document.title)).observe(document.head, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    return seen;
  });
  await page.getByRole("link", { name: "Knowledge", exact: true }).click();
  await expect(page).toHaveTitle("Knowledge · ApexBuild");
  await titles.evaluate((seen) => (seen.length = 0));
  const answered = page.waitForResponse(`**/api/sessions/${ids.archived}`);
  release();
  await (await answered).finished();
  await page.waitForTimeout(300);
  await expect(page).toHaveTitle("Knowledge · ApexBuild");
  expect(await titles.jsonValue()).toEqual([]);

  await page.goBack();
  await expect(page).toHaveTitle("Old spike · ApexBuild");
  await page.goBack();
  await expect(page).toHaveTitle("Tasks · ApexBuild");
  await openWorkspace(page, "Acme");
  await expect(page).toHaveTitle("Tasks · Acme · ApexBuild");
  await page.goBack();
  await expect(page).toHaveTitle("Tasks · ApexBuild");
});

test("it follows a new name", async ({ page }) => {
  await page.goto(`/tasks/${ids.task}`);
  await expect(page).toHaveTitle("#1 Retry failed webhook deliveries · ApexBuild");
  const detail = fixtures[`/api/tasks/${ids.task}`] as { task: object };
  await page.route(`**/api/tasks/${ids.task}`, (route) =>
    route.request().method() === "PATCH"
      ? route.fulfill({ json: { ...detail, task: { ...detail.task, ...route.request().postDataJSON() } } })
      : route.fallback()
  );
  await page.getByLabel("Title").fill("Retry them twice");
  await page.getByLabel("Title").press("Enter");
  await expect(page).toHaveTitle("#1 Retry them twice · ApexBuild");

  // A session's comes with the list, which is read again on every page.
  const list = fixtures["/api/sessions"] as { sessions: { id: string }[] };
  await page.getByRole("link", { name: /^Audit/ }).click();
  await expect(page).toHaveTitle("Audit the invoice exports · ApexBuild");
  await page.route("**/api/sessions?*", (route) =>
    route.fulfill({
      json: { sessions: list.sessions.map((s) => (s.id === ids.subagents ? { ...s, title: "Exports, audited" } : s)) },
    })
  );
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page).toHaveTitle("Exports, audited · ApexBuild");
});

test.describe("what isn't there", () => {
  test.use({ allowed: [/404/] });

  test("has a name of its own, not the last page's", async ({ page }) => {
    await page.goto("/tasks");
    await expect(page).toHaveTitle("Tasks · ApexBuild");
    for (const [path, title] of [
      ["/sessions/00000000-0000-4000-8000-000000000000", "Session · ApexBuild"],
      ["/tasks/00000000-0000-4000-8000-000000000000", "Task · ApexBuild"],
      ["/acme/knowledge/nope", "Article · Acme · ApexBuild"],
      ["/nope/tasks", "Page not found · ApexBuild"],
      ["/knowledge", "Knowledge · ApexBuild"],
    ]) {
      await page.evaluate((to) => {
        history.pushState(null, "", to);
        dispatchEvent(new PopStateEvent("popstate"));
      }, path);
      await expect(page).toHaveTitle(title);
      expect(pathOf(page)).toBe(path);
    }
  });
});
