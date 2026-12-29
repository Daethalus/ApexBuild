// Several tabs of one browser, over plain HTTP as a server without a proxy has
// it: the browser then has six connections for all of them.
import { readdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { BrowserContext, Page } from "@playwright/test";

import { composer, expect, gate, type Person, script, type Step, type Team, test } from "./app.ts";
import type { RunningServer } from "./server.ts";

const reply = (page: Page, text: string) => page.locator(".is-assistant").getByText(text, { exact: true });

/** Playwright shows every page at once: these say themselves whether they are hidden. */
const pretendTabs = (context: BrowserContext) =>
  context.addInitScript(() => {
    let hidden = false;
    Object.defineProperty(document, "hidden", { get: () => hidden });
    Object.defineProperty(document, "visibilityState", { get: () => (hidden ? "hidden" : "visible") });
    addEventListener("test:hidden", (event) => {
      hidden = (event as CustomEvent<boolean>).detail;
      document.dispatchEvent(new Event("visibilitychange"));
    });
  });
const setHidden = (page: Page, hidden: boolean) =>
  page.evaluate((detail) => dispatchEvent(new CustomEvent("test:hidden", { detail })), hidden);

/** Hides the tab and waits until it has let its stream go. */
async function leave(page: Page) {
  const closed = page.waitForEvent("requestfailed", (request) => request.url().includes("/events?after="));
  await setHidden(page, true);
  await closed;
}

/** Everything the page says from now on that it shouldn't on coming back. */
async function watchForFlicker(page: Page) {
  await page.evaluate(() => {
    const seen: string[] = [];
    Object.assign(window, { flicker: seen });
    new MutationObserver(() => {
      const text = document.body.innerText;
      for (const bad of ["Reconnecting", "Loading session", "Couldn't load", "failed"]) {
        if (text.includes(bad) && !seen.includes(bad)) seen.push(bad);
      }
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  return () => page.evaluate(() => (window as unknown as { flicker: string[] }).flicker);
}

const newSession = async ({ api }: Person, team: Team, title: string) =>
  (await api.post<{ session: { id: string } }>("/api/sessions", { workspace: team.slug, title })).session.id;
const send = ({ api }: Person, id: string, ...steps: Step[]) =>
  api.post(`/api/sessions/${id}/runs`, { message: script(...steps) });
const idle = (person: Person, id: string) =>
  expect
    .poll(async () => {
      const { session } = await person.api.get<{ session: { activeRun: unknown; queued: unknown[] } }>(`/api/sessions/${id}`);
      return !session.activeRun && !session.queued.length;
    }, { timeout: 40_000 })
    .toBe(true);

test.beforeEach(async ({ ada, team }) => {
  await ada.api.agent(team.slug, "Manager");
  await pretendTabs(ada.context);
});

test("eight tabs with a session each all load, and the first still follows its own", async ({ ada, team }) => {
  const tabs: { page: Page; id: string }[] = [];
  for (let i = 0; i < 8; i++) {
    const id = await newSession(ada, team, `Session ${i}`);
    const page = await ada.context.newPage();
    if (tabs.length) await setHidden(tabs.at(-1)!.page, true);
    await page.goto(`/sessions/${id}`, { waitUntil: "commit" });
    await expect(page.getByRole("heading", { name: `Session ${i}` })).toBeVisible();
    await expect(composer(page)).toBeVisible();
    tabs.push({ page, id });
  }
  await setHidden(tabs[7].page, true);
  const [{ page, id }] = tabs;
  await setHidden(page, false);
  await send(ada, id, { reply: "Still here." });
  await expect(reply(page, "Still here.")).toHaveCount(1);
});

/** Opens a session with a run at work, and leaves; more happens; comes back. */
async function goneAndBack(person: Person, team: Team, server: RunningServer, meanwhile: (id: string) => Promise<void>) {
  const { page } = person;
  const work = gate(server);
  const id = await newSession(person, team, "Long work");
  // Long enough to scroll.
  await send(person, id, { reply: Array.from({ length: 80 }, (_, i) => `Line ${i}.`).join("\n\n") });
  await idle(person, id);
  await send(person, id, { reply: "Before." }, work.step, { reply: "While away." });
  await page.goto(`/sessions/${id}`);
  await expect(reply(page, "Before.")).toBeVisible();
  await composer(page).fill("Half a thought");
  const scroller = page.getByRole("log").locator("> div").first();
  // It opens gliding to its end. A wheel turned meanwhile goes to the top plus the glide's last step.
  await expect.poll(() => scroller.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeLessThanOrEqual(1);
  await scroller.hover();
  await page.mouse.wheel(0, -100_000);
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(0);
  await scroller.evaluate((element) => (element.scrollTop = 300));

  const row = page.getByRole("complementary").first().getByRole("link", { name: "Long work" });
  await expect(row).toContainText(/Run (queued|in progress)/);

  await leave(page);
  // Waits in the queue until the first run ends, and starts by itself.
  await send(person, id, { reply: "Its turn came." });
  await work.open();
  await idle(person, id);
  await meanwhile(id);
  await expect(reply(page, "While away.")).toHaveCount(0);

  const flicker = await watchForFlicker(page);
  const asked: string[] = [];
  page.on("request", (request) => void asked.push(new URL(request.url()).pathname + new URL(request.url()).search));
  await setHidden(page, false);
  for (const text of ["Before.", "While away.", "Its turn came."]) await expect(reply(page, text)).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  await expect(page.getByText("message queued")).toHaveCount(0);
  // The sidebar is up to date as well.
  await expect(row).toContainText("Last run finished");
  await expect(composer(page)).toHaveValue("Half a thought");
  expect(await scroller.evaluate((element) => element.scrollTop)).toBe(300);
  expect(await flicker()).toEqual([]);

  // It goes on from here.
  await send(person, id, { reply: "And on." });
  await expect(reply(page, "And on.")).toHaveCount(1);
  return { id, asked };
}

test("a tab shown again catches up from the last event it saw", async ({ ada, team, server }) => {
  const { id, asked } = await goneAndBack(ada, team, server, async () => {});
  const streams = asked.filter((url) => url.startsWith(`/api/sessions/${id}/events`));
  expect(streams).toHaveLength(1);
  expect(Number(new URL(streams[0], "http://x").searchParams.get("after"))).toBeGreaterThan(0);
  // One read of the sidebar as it is shown, and few for all that happened meanwhile.
  expect(asked.filter((url) => url.startsWith("/api/sessions?")).length).toBeLessThan(8);
});

test("a tab away for longer than the log goes back loads the session again, unnoticed", async ({ ada, team, server }) => {
  const { id, asked } = await goneAndBack(ada, team, server, async (id) => {
    const file = readdirSync(server.dataDir, { recursive: true }).map(String).find((name) => /\.(db|sqlite)$/.test(name))!;
    const database = new DatabaseSync(path.join(server.dataDir, file));
    database.exec("pragma busy_timeout = 5000");
    database
      .prepare("delete from session_events where session_id = ? and seq < (select max(seq) from session_events where session_id = ?)")
      .run(id, id);
    database.close();
  });
  expect(asked).toContain(`/api/sessions/${id}`);
});

test("switching to another tab and back at once keeps the stream", async ({ ada, team }) => {
  const { page } = ada;
  const id = await newSession(ada, team, "Quick look");
  const streams: string[] = [];
  page.on("request", (request) => void (request.url().includes("/events?after=") && streams.push(request.url())));
  await page.goto(`/sessions/${id}`);
  await expect(composer(page)).toBeVisible();
  await expect.poll(() => streams.length).toBe(1);
  await setHidden(page, true);
  await page.waitForTimeout(1_000);
  await setHidden(page, false);
  await page.waitForTimeout(6_000);
  expect(streams).toHaveLength(1);
});

test("a task's page lets its stream go as well, and catches up", async ({ ada, team, server }) => {
  const { page, api } = ada;
  const work = gate(server);
  const { user } = await api.get<{ user: { id: string } }>("/api/auth/me");
  const { task } = await api.post<{ task: { id: string } }>(`/api/workspaces/${team.slug}/tasks`, {
    title: "Long task",
    description: script({ reply: "Started." }, work.step, { reply: "Finished." }),
    assigneeId: user.id,
  });
  await api.post(`/api/tasks/${task.id}/session`);
  await page.goto(`/tasks/${task.id}`);
  await expect(page.getByText("Started.", { exact: true })).toBeVisible();
  await leave(page);
  await work.open();
  const { session } = await api.get<{ session: { id: string } }>(`/api/tasks/${task.id}`);
  await idle(ada, session.id);
  const flicker = await watchForFlicker(page);
  await expect(page.getByText("Finished.", { exact: true })).toHaveCount(0);
  await setHidden(page, false);
  await expect(page.getByText("Finished.", { exact: true })).toHaveCount(1);
  await expect(page.getByText("Started.", { exact: true })).toHaveCount(1);
  expect(await flicker()).toEqual([]);
});

test("a session archived or restored elsewhere says so where it is open", async ({ ada, team }) => {
  const { page, api } = ada;
  const id = await newSession(ada, team, "Shared");
  const banner = page.getByText("This session is archived and hidden from the sidebar.");
  const row = page.getByRole("complementary").first().getByRole("link", { name: "Shared" });
  await page.goto(`/sessions/${id}`);
  await expect(row).toBeVisible();
  await api.patch(`/api/sessions/${id}`, { archived: true });
  await expect(banner).toBeVisible();
  await expect(row).toHaveCount(0);
  await api.patch(`/api/sessions/${id}`, { archived: false });
  await expect(banner).toHaveCount(0);
  await expect(row).toBeVisible();

  // Many at once, while the tab is hidden; then a message brings it back.
  await leave(page);
  await api.post("/api/sessions/bulk", { action: "archive", ids: [id] });
  await setHidden(page, false);
  await expect(banner).toBeVisible();
  await send(ada, id, { reply: "Back again." });
  await expect(reply(page, "Back again.")).toBeVisible();
  await expect(banner).toHaveCount(0);
});
