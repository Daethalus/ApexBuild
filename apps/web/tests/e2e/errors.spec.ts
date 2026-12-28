// What people see when something is missing, refused or down.
import { expect, test } from "./app.ts";

const nobody = "7b7a2a35-7b06-4b3a-a4f5-000000000000";

test("pages of things that don't exist say so", async ({ ada: { page }, team, allowed }) => {
  allowed.push(new RegExp(` /api/.*(${nobody}|nope).* 404$`), new RegExp(`^GET /(${team.slug}|nowhere)/`));
  for (const [path, text] of [
    [`workflows/${nobody}`, /not found|doesn.t exist/i],
    [`workflows/${nobody}/runs`, /not found|doesn.t exist/i],
    [`agents/${nobody}`, /not found|doesn.t exist|no longer exists/i],
    ["knowledge/nope", /There is no such article/],
    ["no/such/page", /This page could not be found/],
  ] as const) {
    await page.goto(`/${team.slug}/${path}`);
    await expect(page.getByText(text).first(), path).toBeVisible();
  }
  for (const [path, text] of [
    [`/sessions/${nobody}`, "Session not found"],
    [`/tasks/${nobody}`, "Task not found"],
  ] as const) {
    await page.goto(path);
    await expect(page.getByText(text).first(), path).toBeVisible();
  }
});

test("empty pages say what to do first", async ({ ada: { page }, team }) => {
  for (const [path, text] of [
    ["/sessions", /manager/i],
    ["/sessions/all", /No sessions/],
    ["/inbox", "Nothing here — you're all caught up."],
    ["tasks", "No tasks yet"],
    ["workflows", /No workflows yet/],
    ["agents", /No .*agents/i],
    ["settings/repositories", "No repositories yet."],
    ["settings/connectors", "No connectors yet"],
  ] as const) {
    await page.goto(path.startsWith("/") ? path : `/${team.slug}/${path}`);
    await expect(page.getByText(text).filter({ visible: true }).first(), path).toBeVisible();
  }
});

test("a failed request says so, and Retry tries again", async ({ ada: { page }, team, allowed }) => {
  allowed.push(/^GET .*\/(workflows|knowledge) 503$/);
  for (const page_ of ["workflows", "knowledge"]) {
    const url = `**/api/workspaces/${team.slug}/${page_}`;
    await page.route(url, (route) => route.fulfill({ status: 503, json: { error: "The database is busy." } }));
    await page.goto(`/${team.slug}/${page_}`);
    await expect(page.getByText(/The database is busy\./).filter({ visible: true })).toBeVisible();
    await page.unroute(url);
    await page.getByRole("button", { name: /Retry|Try again/ }).filter({ visible: true }).click();
    await expect(page.getByText(/The database is busy\./)).toHaveCount(0);
  }
});
