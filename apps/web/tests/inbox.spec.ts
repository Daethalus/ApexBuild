import type { Page } from "@playwright/test";

import { expect, pathOf, test } from "./app.ts";
import { fixtures } from "./mock/api.ts";

type Workspace = { id: string; name: string; slug: string };
const [acme, lab] = ["acme", "research-lab"].map((slug) => {
  const { workspaces } = fixtures["/api/workspaces"] as { workspaces: Workspace[] };
  const { id, name } = workspaces.find((workspace) => workspace.slug === slug)!;
  return { id, name, slug };
});

const item = (id: string, workspace: Workspace, title: string) => ({
  id,
  kind: "failure",
  title,
  from: "Watchdog",
  preview: "Look at this.",
  body: `All about ${title}.`,
  when: "2026-12-27T15:26:25.772Z",
  unread: true,
  archived: false,
  workspace,
});

/** A server with one inbox: two items of Acme and one of the lab. `writes` are the changes asked for. */
async function serve(page: Page) {
  let items = [item("a1", acme, "Acme one"), item("a2", acme, "Acme two"), item("l1", lab, "Lab one")];
  const writes: string[] = [];
  await page.route(/\/api\/inbox(\/|\?|$)/, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const [id, restore] = url.pathname.split("/").slice(3);
    if (request.method() === "GET") {
      const archived = url.searchParams.get("archived") === "true";
      const listed = items.filter((entry) => entry.archived === archived);
      const unreadOf = ({ id }: Workspace) =>
        items.filter((entry) => !entry.archived && entry.unread && entry.workspace.id === id).length;
      const counts = { [acme.id]: unreadOf(acme), [lab.id]: unreadOf(lab) };
      return route.fulfill({ json: { items: listed, unread: listed.filter(({ unread }) => unread).length, counts } });
    }
    const body = request.postDataJSON() as { action?: string; workspace?: string } | null;
    writes.push([request.method(), id, restore, body && JSON.stringify(body)].filter(Boolean).join(" "));
    const archived = request.method() === "DELETE" || body?.action === "archive-all";
    const changes = (entry: (typeof items)[number]) =>
      id ? entry.id === id : !body?.workspace || entry.workspace.slug === body.workspace;
    items = items.map((entry) => (changes(entry) ? { ...entry, unread: false, archived } : entry));
    return route.fulfill({ json: {} });
  });
  return writes;
}

const main = (page: Page) => page.getByRole("main").filter({ visible: true });
const rows = (page: Page) => main(page).getByRole("listitem");
const filter = (page: Page, name: string) => main(page).getByRole("button", { name, exact: true });
const choose = async (page: Page, from: string, to: string) => {
  await filter(page, from).click();
  await page.getByRole("option", { name: new RegExp(`^${to}`) }).click();
};
const link = (page: Page, name: string | RegExp) => page.getByRole("link", { name });

test("one inbox has the items of every workspace, and each says which", async ({ page }) => {
  await serve(page);
  await page.goto("/");
  await link(page, "Inbox 3 unread").click();
  await expect.poll(() => pathOf(page)).toBe("/inbox");
  await expect(rows(page)).toHaveText([/Acme one.*Acme · Watchdog/, /Acme two.*Acme · Watchdog/, /Lab one.*Research lab · Watchdog/]);

  await rows(page).filter({ hasText: "Lab one" }).click();
  await expect(page.getByRole("article")).toContainText("From Watchdog in Research lab");
  await expect(link(page, "Inbox 2 unread")).toBeVisible();
  await page.getByRole("article").getByRole("link", { name: "Research lab" }).click();
  await expect.poll(() => pathOf(page)).toBe("/research-lab/tasks");
  await expect(link(page, "Account home 2 unread")).toBeVisible();
});

test("with one workspace chosen, only its items are shown and changed", async ({ page }) => {
  const writes = await serve(page);
  await page.goto("/inbox");
  await expect(rows(page)).toHaveCount(3);
  await choose(page, "All workspaces", "Acme");
  await expect(rows(page)).toHaveText([/Acme one/, /Acme two/]);
  await page.getByRole("button", { name: "Mark all read" }).click();
  await expect(link(page, "Inbox 1 unread")).toBeVisible();
  await expect(page.getByRole("button", { name: "Mark all read" })).toBeDisabled();

  await page.getByRole("button", { name: "Archive all" }).click();
  await expect(page.getByRole("dialog")).toContainText("Archive all of Acme's items?");
  await expect(page.getByRole("dialog")).toContainText("All 2 items leave the inbox.");
  await page.getByRole("dialog").getByRole("button", { name: "Archive all" }).click();
  await expect(main(page)).toContainText("Nothing here — you're all caught up.");
  expect(writes).toEqual([
    `PATCH ${JSON.stringify({ action: "read-all", workspace: "acme" })}`,
    `PATCH ${JSON.stringify({ action: "archive-all", workspace: "acme" })}`,
  ]);

  // The filter is the archived view's too.
  await page.getByRole("button", { name: "Archived", exact: true }).click();
  await expect(rows(page)).toHaveText([/Acme one/, /Acme two/]);
  await choose(page, "Acme", "Research lab");
  await expect(main(page)).toContainText("No archived notifications.");
  await page.getByRole("button", { name: "Inbox", exact: true }).click();
  await expect(rows(page)).toHaveText([/Lab one/]);

  await choose(page, "Research lab", "All workspaces");
  await page.getByRole("button", { name: "Archive all" }).click();
  await expect(page.getByRole("dialog")).toContainText("Archive the whole inbox?");
  await page.getByRole("dialog").getByRole("button", { name: "Archive all" }).click();
  await expect(main(page)).toContainText("Nothing here — you're all caught up.");
  expect(writes.at(-1)).toBe(`PATCH ${JSON.stringify({ action: "archive-all" })}`);
  await expect(link(page, /^Inbox/)).toHaveAccessibleName("Inbox");
});

test("the address can choose the workspace, and one that isn't there chooses none", async ({ page }) => {
  await serve(page);
  await page.goto("/inbox?workspace=research-lab");
  await expect(rows(page)).toHaveText([/Lab one/]);
  await expect(filter(page, "Research lab")).toBeVisible();
  await page.goto("/inbox?workspace=nope");
  await expect(rows(page)).toHaveCount(3);
  await expect(filter(page, "All workspaces")).toBeVisible();
});

test("the overview's unread count of a workspace opens its items", async ({ page }) => {
  await serve(page);
  await page.goto("/");
  await link(page, /unread in Acme$/).click();
  await expect.poll(() => pathOf(page) + new URL(page.url()).search).toBe("/inbox?workspace=acme");
  await expect(rows(page)).toHaveText([/Acme one/, /Acme two/]);
});

test("with a single workspace there is nothing to choose", async ({ page }) => {
  await serve(page);
  const { workspaces } = fixtures["/api/workspaces"] as { workspaces: Workspace[] };
  await page.route("**/api/workspaces", (route) => route.fulfill({ json: { workspaces: workspaces.slice(0, 1) } }));
  await page.goto("/inbox");
  await expect(rows(page).first()).toBeVisible();
  await expect(filter(page, "All workspaces")).toHaveCount(0);
});
