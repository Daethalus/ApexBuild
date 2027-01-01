import type { Page, Route } from "@playwright/test";

import { expect, ids, openWorkspace, pathOf, test } from "./app.ts";
import { fixtures, newTasks } from "./mock/api.ts";

const card = (page: Page, title: string) =>
  page.getByRole("link", { name: new RegExp(`^Open .*: ${title}$`) }).filter({ visible: true });
/** A card with everything on it. */
const cardBox = (page: Page, title: string) =>
  page.locator("[draggable=true]").filter({ hasText: title, visible: true });
const column = (page: Page, status: string) =>
  page.getByRole("region", { name: status, exact: true }).filter({ visible: true });
const row = (page: Page, title: string) =>
  page.getByRole("main").getByRole("listitem").filter({ hasText: title, visible: true });

/** The new-task form shown now, and its workspace select. */
const form = (page: Page) => page.locator("#new-task").filter({ visible: true });
const select = (page: Page, name: string) => form(page).getByRole("button", { name, exact: true });
const pick = async (page: Page, from: string, to: RegExp) => {
  await select(page, from).click();
  await page.getByRole("option", { name: to }).click();
};

/** Closes the open menus. One that is still opening doesn't take the key yet. */
const closeMenus = (page: Page) =>
  expect(async () => {
    if (await page.getByRole("menu").count()) await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0, { timeout: 500 });
  }).toPass();

/** Leaves a task's page by its key, once the page listens to it. */
const leaveTask = (page: Page, to: string) =>
  expect(async () => {
    if (pathOf(page) !== to) await page.keyboard.press("Escape");
    expect(pathOf(page)).toBe(to);
  }).toPass();

/** Requests of the page whose path matches, as `GET /api/…`. */
function requests(page: Page, pattern: RegExp) {
  const seen: string[] = [];
  page.on("request", (request) => {
    const { pathname, search } = new URL(request.url());
    if (pattern.test(pathname)) seen.push(`${request.method()} ${pathname}${search}`);
  });
  return seen;
}

/** Holds the answers to `url` until the returned function is called. */
async function hold(page: Page, url: string, answer: (route: Route) => Promise<void> = (route) => route.fallback()) {
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route(url, async (route) => {
    await released;
    await answer(route);
  });
  return release;
}

const bodyOf = (page: Page, method: string, path: string) =>
  page
    .waitForRequest((request) => request.method() === method && new URL(request.url()).pathname === path)
    .then((request) => request.postDataJSON());

const papers = "Summarize the scheduling papers";
const timer = "Fix the benchmark's timer";
const webhooks = "Retry failed webhook deliveries";

test.describe("the user's tasks", () => {
  test("come from every workspace, with one request, and say whose they are", async ({ page }) => {
    const seen = requests(page, /^\/api\/.*(tasks|members|labels|agents)/);
    await page.goto("/tasks");
    await expect(column(page, "In progress").locator("[draggable=true]")).toHaveCount(2);
    await expect(cardBox(page, papers).getByTitle("Research lab")).toBeVisible();
    await expect(cardBox(page, webhooks).getByTitle("Acme")).toBeVisible();
    // Not the user's.
    await expect(card(page, "Order more disks")).toHaveCount(0);
    await expect(card(page, "Add dark mode to invoices")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Labels", exact: true })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Tasks", exact: true }).first()).toHaveAttribute("aria-current", "page");
    await page.waitForLoadState("networkidle");
    expect(seen).toEqual(["GET /api/tasks"]);

    // The title isn't under the link that covers the card.
    await cardBox(page, papers).getByTitle("Research lab").hover({ timeout: 2_000 });
    await page.getByRole("button", { name: "List view" }).click();
    await expect(row(page, papers).getByTitle("Research lab")).toBeVisible();
  });

  test("have their workspace's whole name, cut short where it is too long", async ({ page }) => {
    const long = "The workspace with the very long name of the whole platform team";
    // The tasks' year: in another one their dates say it, which takes room from the name.
    await page.clock.setFixedTime("2026-12-28T12:00:00Z");
    await page.route("**/api/tasks", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      for (const { workspace } of body.tasks) if (workspace.slug === "acme") workspace.name = long;
      await route.fulfill({ response, json: body });
    });
    for (const width of [1440, 800, 390]) {
      await page.setViewportSize({ width, height: 900 });
      for (const view of ["Board view", "List view"]) {
        await page.goto("/tasks");
        await page.getByRole("button", { name: view }).click();
        const box = (title: string) => (view === "Board view" ? cardBox(page, title) : row(page, title));
        const name = box(webhooks).getByTitle(long);
        await name.scrollIntoViewIfNeeded();
        await expect(name).toBeInViewport({ ratio: 1 });
        // Enough of it to tell it from the others, and of the title.
        expect((await name.boundingBox())!.width).toBeGreaterThan(120);
        expect((await box(webhooks).getByText(webhooks).boundingBox())!.width).toBeGreaterThan(150);
        await expect(box(papers).getByTitle("Research lab")).toContainText("Research lab");
        expect(await box(webhooks).evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
      }
    }
    // It opens the task, like the rest of the row.
    await row(page, webhooks).getByTitle(long).click();
    await expect.poll(() => pathOf(page)).toBe(`/tasks/${ids.task}`);
  });

  test("a workspace's own board doesn't name it", async ({ page }) => {
    await page.goto("/acme/tasks");
    await expect(cardBox(page, webhooks)).toBeVisible();
    await expect(cardBox(page, webhooks).getByTitle("Acme")).toHaveCount(0);
  });

  test("are filtered by workspace, and by a label of one of them", async ({ page }) => {
    await page.goto("/tasks");
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    const menu = page.getByRole("menu");
    await expect(menu.getByText("Assignee")).toHaveCount(0);
    // Both have a "bug", each under its workspace.
    await menu.getByRole("group", { name: "Research lab" }).getByRole("menuitemcheckbox", { name: "bug" }).click();
    await closeMenus(page);
    await expect(card(page, timer)).toBeVisible();
    await expect(page.getByText("1 task", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Clear" }).click();

    await page.getByRole("button", { name: "Filter", exact: true }).click();
    await menu.getByRole("menuitemcheckbox", { name: "Acme" }).click();
    await closeMenus(page);
    await expect(card(page, webhooks)).toBeVisible();
    await expect(card(page, papers)).toHaveCount(0);
    await page.keyboard.press("/");
    await expect(page.getByLabel("Search tasks")).toBeFocused();
    await page.keyboard.type("nothing like it");
    await page.getByRole("button", { name: "List view" }).click();
    await expect(page.getByText("No tasks match these filters.")).toBeVisible();
  });

  test("get labels and assignees of their own workspace, each loaded once", async ({ page }) => {
    const seen = requests(page, /^\/api\/.*(members|labels)/);
    await page.goto("/tasks");
    await cardBox(page, papers).hover();
    await cardBox(page, papers).getByRole("button", { name: /^Actions for/ }).click();
    await page.getByRole("menuitem", { name: "Labels" }).click();
    const paper = page.getByRole("menuitemcheckbox", { name: "paper" });
    await expect(paper).toBeChecked();
    await expect(page.getByRole("menuitemcheckbox", { name: "backend" })).toHaveCount(0);
    await expect(page.getByText("Manage labels…")).toHaveCount(0);
    const change = bodyOf(page, "PATCH", "/api/tasks/7b0c2e11-4d5a-4c7e-8f10-000000000001");
    await page.getByRole("menuitemcheckbox", { name: "bug" }).click();
    expect(await change).toEqual({ addLabelIds: ["5d3f1c80-7a41-4e0b-9a63-0c2f5b8e1a01"] });
    await closeMenus(page);
    await expect(cardBox(page, papers).getByTitle("bug")).toBeVisible();

    await page.getByRole("button", { name: "List view" }).click();
    const assignee = (title: string) => row(page, title).getByRole("button", { name: "Assignee: Ada Lovelace" });
    for (const title of [papers, timer]) {
      await assignee(title).click();
      await expect(page.getByRole("menuitemradio", { name: "Ada Lovelace (me)" })).toBeVisible();
      await expect(page.getByText("Loading members…")).toHaveCount(0);
      await expect(page.getByRole("menuitemradio", { name: "Grace Hopper" })).toHaveCount(0);
      await closeMenus(page);
    }
    await assignee(webhooks).click();
    await expect(page.getByRole("menuitemradio", { name: "Grace Hopper" })).toBeVisible();
    expect(seen).toEqual([
      "GET /api/workspaces/research-lab/tasks/labels",
      "GET /api/workspaces/research-lab/members",
      "GET /api/workspaces/acme/members",
    ]);
  });

  test("leave the page when handed over, with a way back to them", async ({ page }) => {
    await page.goto("/tasks");
    await page.getByRole("button", { name: "List view" }).click();
    await row(page, webhooks).getByRole("button", { name: /^Assignee:/ }).click();
    await page.getByRole("menuitemradio", { name: "Grace Hopper" }).click();
    await expect(row(page, webhooks)).toHaveCount(0);
    await expect(page.getByRole("status")).toContainText(`“${webhooks}” is now assigned to Grace Hopper.`);
    await page.getByRole("link", { name: "Open task" }).click();
    await expect.poll(() => pathOf(page)).toBe(`/tasks/${ids.task}`);
    // Back on the page it reads the list again; nothing was stored here.
    await expect(page.getByLabel("Title").filter({ visible: true })).toHaveValue(webhooks);
    await leaveTask(page, "/tasks");

    await row(page, papers).getByRole("button", { name: /^Assignee:/ }).click();
    await page.getByRole("menuitemradio", { name: "No assignee" }).click();
    await expect(row(page, papers)).toHaveCount(0);
    await expect(page.getByRole("status")).toContainText("no longer assigned to you");
  });

  test.describe("when a request fails", () => {
    test.use({ allowed: [/50\d|404/] });

    test("a task handed over comes back", async ({ page }) => {
      await page.route(`**/api/tasks/${ids.task}`, (route) =>
        route.fulfill({ status: 503, json: { error: "Try again later" } })
      );
      await page.goto("/tasks");
      await page.getByRole("button", { name: "List view" }).click();
      await row(page, webhooks).getByRole("button", { name: /^Assignee:/ }).click();
      await page.getByRole("menuitemradio", { name: "No assignee" }).click();
      await expect(page.getByRole("alert")).toContainText("Try again later");
      await expect(row(page, webhooks)).toBeVisible();
    });

    test("archiving a column says which part of it stayed", async ({ page }) => {
      const archive = (page: Page) => column(page, "In progress").getByRole("button", { name: "In progress actions" }).click();
      await page.goto("/tasks");
      const [acme, lab] = [
        bodyOf(page, "POST", "/api/workspaces/acme/tasks/archive"),
        bodyOf(page, "POST", "/api/workspaces/research-lab/tasks/archive"),
      ];
      await archive(page);
      await page.getByRole("menuitem", { name: "Archive all (2)" }).click();
      await expect(page.getByRole("status")).toContainText("Archived 2 tasks.");
      expect((await acme).ids).toEqual([ids.task]);
      expect((await lab).ids).toEqual(["7b0c2e11-4d5a-4c7e-8f10-000000000001"]);

      await page.route("**/api/workspaces/research-lab/tasks/archive", (route) =>
        route.fulfill({ status: 404, json: { error: "Workspace not found" } })
      );
      await archive(page);
      await page.getByRole("menuitem", { name: "Archive all (2)" }).click();
      await expect(page.getByRole("alert")).toContainText(
        "Archived 1 task, but not those in Research lab: Workspace not found"
      );
    });

    test("members that didn't load are asked for again", async ({ page }) => {
      let fail = true;
      await page.route("**/api/workspaces/acme/members", (route) =>
        fail ? route.fulfill({ status: 500, json: { error: "No" } }) : route.fallback()
      );
      await page.goto("/tasks");
      await page.getByRole("button", { name: "List view" }).click();
      const assignee = row(page, webhooks).getByRole("button", { name: /^Assignee:/ });
      await assignee.click();
      await expect(page.getByText("Couldn't load the other members")).toBeVisible();
      await closeMenus(page);
      fail = false;
      await assignee.click();
      await expect(page.getByRole("menuitemradio", { name: "Grace Hopper" })).toBeVisible();
    });
  });

  test("a list read before a change doesn't undo it", async ({ page }) => {
    await page.goto("/tasks");
    await card(page, webhooks).click();
    // The URL changes before the page does. A list that was never hidden isn't read again.
    await expect(page.getByLabel("Title").filter({ visible: true })).toHaveValue(webhooks);
    // The list is shown as it was while it is read again.
    let answers = 0;
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/api/tasks", async (route) => {
      if (answers++ === 0) {
        const response = await route.fetch();
        await released;
        return route.fulfill({ response });
      }
      const response = await route.fetch();
      const body = await response.json();
      for (const task of body.tasks) if (task.id === ids.task) task.status = "todo";
      return route.fulfill({ response, json: body });
    });
    await page.goBack();
    await cardBox(page, webhooks).dragTo(column(page, "Todo"));
    await expect(column(page, "Todo").getByText(webhooks)).toBeVisible();
    release();
    await expect.poll(() => answers).toBe(2);
    await expect(column(page, "Todo").getByText(webhooks)).toBeVisible();
  });

  test("a title that is saved after the list was read shows up in it", async ({ page }) => {
    await page.goto("/tasks");
    await card(page, webhooks).click();
    const title = page.getByLabel("Title").filter({ visible: true });
    await expect(title).toHaveValue(webhooks);
    let saved = "";
    let reads = 0;
    await page.route("**/api/tasks", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      for (const task of body.tasks) if (task.id === ids.task && saved) task.title = saved;
      await route.fulfill({ response, json: body });
      reads++;
    });
    const release = await hold(page, `**/api/tasks/${ids.task}`, async (route) => {
      saved = route.request().postDataJSON().title;
      await route.fallback();
    });
    // It is only sent when the field loses the focus: as the page goes.
    const change = bodyOf(page, "PATCH", `/api/tasks/${ids.task}`);
    await title.fill("Retry them twice");
    await page.goBack();
    expect(await change).toEqual({ title: "Retry them twice" });
    await expect(card(page, webhooks)).toBeVisible();
    await expect.poll(() => reads).toBe(1);
    release();
    await expect(card(page, "Retry them twice")).toBeVisible();
    expect(reads).toBe(2);
  });

  test("the cards follow the managers, only while the page is shown", async ({ page }) => {
    await page.clock.install();
    let state = "running";
    let reads = 0;
    await page.route("**/api/tasks", async (route) => {
      reads++;
      const response = await route.fetch();
      const body = await response.json();
      const session = { id: "s", agentId: null, userId: null, state, activeRunId: null, updatedAt: "2026-12-27T15:24:51.400Z" };
      return route.fulfill({ response, json: { ...body, sessions: { [ids.task]: session } } });
    });
    await page.goto("/tasks");
    await expect(cardBox(page, webhooks).getByLabel("Manager: Working")).toBeVisible();
    await page.getByRole("link", { name: "Overview" }).click();
    await expect(page.getByRole("heading", { name: "Overview" }).first()).toBeVisible();
    const before = reads;
    await page.clock.runFor(20_000);
    expect(reads).toBe(before);
    await page.getByRole("link", { name: "Tasks", exact: true }).click();
    await expect.poll(() => reads).toBe(before + 1);
    state = "completed";
    await page.clock.runFor(5_100);
    await expect(cardBox(page, webhooks).getByLabel("Manager: Finished its turn")).toBeVisible();
    // Nothing works any more: no more reading.
    const after = reads;
    await page.clock.runFor(20_000);
    expect(reads).toBe(after);
  });

  test("say what to do when there are none", async ({ page }) => {
    let { workspaces } = fixtures["/api/workspaces"] as { workspaces: object[] };
    await page.route("**/api/workspaces", (route) => route.fulfill({ json: { workspaces } }));
    await page.route("**/api/tasks", (route) => route.fulfill({ json: { tasks: [], labels: [], sessions: {} } }));
    await page.goto("/tasks");
    await expect(page.getByRole("heading", { name: "Nothing assigned to you" })).toBeVisible();
    await page.getByRole("main").getByRole("link", { name: "Research lab" }).click();
    await expect.poll(() => pathOf(page)).toBe("/research-lab/tasks");
    workspaces = [];
    await page.goto("/tasks");
    await expect(page.getByRole("heading", { name: "No workspace yet" })).toBeVisible();
    await page.getByRole("main").getByRole("button", { name: "Create workspace" }).click();
    await expect(page.getByRole("dialog").getByLabel("Name")).toBeVisible();
  });
});

test.describe("a new task", () => {
  test("from the user's tasks is theirs, and going back leads there", async ({ page }) => {
    await page.goto("/tasks");
    await column(page, "In review").getByRole("button", { name: "Add a task to In review" }).click();
    await expect(page).toHaveURL(/\/tasks\/new\?status=in_review$/);
    await expect(form(page).getByRole("button", { name: "Assignee: Ada Lovelace" })).toBeVisible();
    await page.getByLabel("Title").filter({ visible: true }).fill("Read the logs");
    await page.getByLabel("Description").filter({ visible: true }).fill("All of them.");
    await form(page).getByRole("button", { name: /^Priority:/ }).click();
    await page.getByRole("menuitemradio", { name: "High" }).click();
    await form(page).getByRole("button", { name: /^Labels:/ }).click();
    await page.getByRole("option", { name: "backend" }).click();
    await page.keyboard.press("Escape");
    await expect(form(page).getByRole("button", { name: "Labels: backend" })).toBeVisible();

    await pick(page, "Acme", /Research lab/);
    // The label is Acme's; the rest stays.
    await expect(form(page).getByRole("button", { name: "Labels: No labels" })).toBeVisible();
    const created = bodyOf(page, "POST", "/api/workspaces/research-lab/tasks");
    await page.getByRole("button", { name: "Create task" }).filter({ visible: true }).click();
    expect(await created).toEqual({
      title: "Read the logs",
      description: "All of them.",
      status: "in_review",
      priority: "high",
      assigneeId: "e85f94b1-3d2f-4a49-9262-6fe51a6d2793",
      labelIds: [],
    });
    await expect.poll(() => pathOf(page)).toBe(`/tasks/${newTasks["research-lab"]}`);
    await page.goBack();
    await expect.poll(() => pathOf(page)).toBe("/tasks");
    await expect(card(page, papers)).toBeVisible();
  });

  test("from a board is in its workspace, unassigned, and going back leads there", async ({ page }) => {
    await page.goto("/research-lab/tasks");
    await expect(card(page, "Order more disks")).toBeVisible();
    await page.keyboard.press("c");
    // The URL doesn't name the workspace.
    await expect.poll(() => new URL(page.url()).pathname + new URL(page.url()).search).toBe("/tasks/new");
    await expect(select(page, "Research lab")).toBeVisible();
    await expect(form(page).getByRole("button", { name: "Assignee: Unassigned" })).toBeVisible();
    // A reload keeps it.
    await page.reload();
    await expect(select(page, "Research lab")).toBeVisible();
    await expect(page.getByRole("main").getByRole("link", { name: "Tasks", exact: true })).toHaveAttribute("href", "/research-lab/tasks");
    await page.getByLabel("Title").fill("Water the plants");
    await page.keyboard.press("Control+Enter");
    await expect.poll(() => pathOf(page)).toBe(`/tasks/${newTasks["research-lab"]}`);
    await leaveTask(page, "/research-lab/tasks");

    // Another board's form is another one, though the last is kept.
    await page.goto("/acme/tasks");
    await page.getByRole("button", { name: "List view" }).click();
    await page.getByRole("link", { name: "New Todo task" }).click();
    await expect(select(page, "Acme")).toBeVisible();
    await expect(form(page).getByRole("button", { name: "Status: Todo" })).toBeVisible();
  });

  test("keeps an assignee only where they are a member", async ({ page }) => {
    await page.goto("/tasks/new");
    await form(page).getByRole("button", { name: /^Assignee:/ }).click();
    await page.getByRole("menuitemradio", { name: "Grace Hopper" }).click();
    const release = await hold(page, "**/api/workspaces/research-lab/members");
    await page.getByLabel("Title").fill("Hand it to Grace");
    await pick(page, "Acme", /Research lab/);
    // Whether she is one isn't known yet: nothing is sent on a guess.
    await expect(form(page).getByRole("button", { name: "Assignee: Loading…" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Create task" })).toBeDisabled();
    release();
    await expect(form(page).getByRole("button", { name: "Assignee: Unassigned" })).toBeVisible();
    const created = bodyOf(page, "POST", "/api/workspaces/research-lab/tasks");
    await page.getByRole("button", { name: "Create task" }).click();
    expect((await created).assigneeId).toBeNull();
  });

  test("doesn't take the late answers of the workspace picked before", async ({ page }) => {
    const members = await hold(page, "**/api/workspaces/acme/members");
    const labels = await hold(page, "**/api/workspaces/acme/tasks/labels");
    await page.goto("/tasks/new");
    await pick(page, "Acme", /Research lab/);
    await form(page).getByRole("button", { name: /^Labels:/ }).click();
    await expect(page.getByRole("option", { name: "paper" })).toBeVisible();
    const late = [page.waitForResponse("**/api/workspaces/acme/members"), page.waitForResponse("**/api/workspaces/acme/tasks/labels")];
    members();
    labels();
    for (const response of await Promise.all(late)) await response.finished();
    await expect(page.getByRole("option", { name: "backend" })).toHaveCount(0);
    await expect(page.getByRole("option", { name: "paper" })).toBeVisible();
    await page.keyboard.press("Escape");
    await form(page).getByRole("button", { name: /^Assignee:/ }).click();
    await expect(page.getByRole("menuitemradio", { name: "Ada Lovelace (me)" })).toBeVisible();
    await expect(page.getByRole("menuitemradio", { name: "Grace Hopper" })).toHaveCount(0);
  });

  test("created after the user left doesn't take them away", async ({ page }) => {
    await page.goto("/tasks");
    await expect(card(page, papers)).toBeVisible();
    await page.keyboard.press("c");
    await page.getByLabel("Title").filter({ visible: true }).fill("Slow one");
    const release = await hold(page, "**/api/workspaces/acme/tasks");
    await page.getByRole("button", { name: "Create task" }).filter({ visible: true }).click();
    await page.getByRole("link", { name: "Knowledge" }).click();
    await expect.poll(() => pathOf(page)).toBe("/knowledge");
    const answered = page.waitForResponse((response) => response.request().method() === "POST");
    release();
    await (await answered).finished();
    await page.waitForTimeout(300);
    expect(pathOf(page)).toBe("/knowledge");
    // Its form must not offer to create it a second time.
    await page.goBack();
    await expect(page.getByLabel("Title").filter({ visible: true })).toHaveValue("");
  });

  test.describe("in a workspace the user lost", () => {
    test.use({ allowed: [/404/] });

    test("isn't sent to another one", async ({ page }) => {
      let { workspaces } = fixtures["/api/workspaces"] as { workspaces: { slug: string }[] };
      await page.route("**/api/workspaces", (route) => route.fulfill({ json: { workspaces } }));
      await page.goto("/acme/tasks");
      await expect(card(page, "Add dark mode to invoices")).toBeVisible();
      await page.keyboard.press("c");
      await page.getByLabel("Title").fill("For Acme only");
      await page.route("**/api/workspaces/acme/tasks", (route) =>
        route.fulfill({ status: 404, json: { error: "Workspace not found" } })
      );
      workspaces = workspaces.filter(({ slug }) => slug !== "acme");
      await page.getByRole("button", { name: "Create task" }).click();
      await expect(page.getByText("Workspace not found")).toBeVisible();
      await expect(select(page, "Select a workspace")).toBeVisible();
      await expect(page.getByRole("button", { name: "Create task" })).toBeDisabled();
      await expect(page.getByLabel("Title")).toHaveValue("For Acme only");
    });
  });
});

test("the keys of a page act on the shown one only", async ({ page }) => {
  await page.goto("/tasks");
  await expect(card(page, papers)).toBeVisible();
  await openWorkspace(page, "Research lab");
  await expect(card(page, "Order more disks")).toBeVisible();
  // Both pages are alive now.
  await page.keyboard.press("/");
  await expect(page.getByLabel("Search tasks").filter({ visible: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await page.keyboard.press("c");
  await expect.poll(() => pathOf(page)).toBe("/tasks/new");
  await expect(select(page, "Research lab")).toBeVisible();
  await page.goBack();
  await expect.poll(() => pathOf(page)).toBe("/research-lab/tasks");
});

test("a task's page leads back to where it was opened", async ({ page }) => {
  await page.goto("/tasks");
  await card(page, webhooks).click();
  await expect(page.getByLabel("Title").filter({ visible: true })).toHaveValue(webhooks);
  await leaveTask(page, "/tasks");
  await page.goto("/acme/tasks");
  await card(page, webhooks).click();
  await expect(page.getByLabel("Title").filter({ visible: true })).toHaveValue(webhooks);
  await leaveTask(page, "/acme/tasks");
});

test.describe("a task that doesn't load", () => {
  test.use({ allowed: [/500/] });

  test("is loaded again with a button", async ({ page }) => {
    let failing = true;
    await page.route(`**/api/tasks/${ids.task}`, (route) =>
      failing ? route.fulfill({ status: 500, json: { error: "Broken" } }) : route.fallback()
    );
    const { task } = fixtures[`/api/tasks/${ids.task}`] as { task: { title: string } };
    const main = page.getByRole("main").filter({ visible: true });
    await page.goto(`/tasks/${ids.task}`);
    await expect(main.getByText("Couldn't load this task")).toBeVisible();
    await main.getByRole("button", { name: "Try again" }).click();
    await expect(main.getByText("Couldn't load this task")).toBeVisible();
    failing = false;
    await main.getByRole("button", { name: "Try again" }).click();
    await expect(main.getByRole("heading", { level: 1 })).toContainText(task.title);

    // The same when it was there, and fails as the page is shown again.
    failing = true;
    await page.getByRole("link", { name: "Knowledge", exact: true }).click();
    await expect(page.getByText("Manager / worker knowledge")).toBeVisible();
    await page.goBack();
    await expect(main.getByText("Couldn't load this task")).toBeVisible();
    failing = false;
    await main.getByRole("button", { name: "Try again" }).click();
    await expect(main.getByRole("heading", { level: 1 })).toContainText(task.title);
  });
});
