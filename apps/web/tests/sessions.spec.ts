import type { Page, Route } from "@playwright/test";

import { expect, ids, openWorkspace, pathOf, placeButton, setCookies, test } from "./app.ts";
import { fixtures, type Listed, newSessions, sessionList } from "./mock/api.ts";

const visible = { visible: true };
const composer = (page: Page) =>
  page.getByPlaceholder(/^(Message ApexBuild|Ask your director)/).filter(visible);
/** The buttons of the composer's selects, by what they show. */
const select = (page: Page, name: string | RegExp) =>
  page.locator("form").filter(visible).getByRole("button", { name });
const submit = (page: Page) => page.getByRole("button", { name: "Submit" }).filter(visible);

async function pick(page: Page, from: string, to: string | RegExp) {
  await select(page, from).click();
  await page.getByRole("option", { name: to }).click();
}

/** What the page POSTs to `path`, a glob. */
const sentTo = (page: Page, path: string) =>
  page
    .waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname === path)
    .then((request) => request.postDataJSON());

/** Holds the answers to `url` until `release` is called. */
async function hold(page: Page, url: string) {
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route(url, async (route: Route) => {
    await released;
    await route.fallback();
  });
  return () => release();
}

test("the text and files stay when the select changes, and the message goes to the choice", async ({ page }) => {
  await page.goto("/sessions");
  await composer(page).fill("Read these notes");
  await page.locator('input[type="file"]').first().setInputFiles({
    name: "notes.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("notes"),
  });
  await expect(page.getByText("notes.txt").filter(visible)).toBeVisible();

  // The director takes no files: the message can't go out, and the page says why.
  await pick(page, "Acme", /Director/);
  await expect(composer(page)).toHaveValue("Read these notes");
  await expect(page.getByText(/The director takes no files/)).toBeVisible();
  await expect(submit(page)).toBeDisabled();
  await expect(page.getByRole("button", { name: "Attach files" }).filter(visible)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Autonomy: Ask first" })).toBeVisible();
  await composer(page).press("Enter");
  expect(pathOf(page)).toBe("/sessions");

  await pick(page, "Director", /Research lab/);
  await expect(select(page, "Scholar")).toBeVisible();
  await expect(composer(page)).toHaveValue("Read these notes");
  await expect(page.getByText("notes.txt").filter(visible)).toBeVisible();

  const id = newSessions["research-lab"];
  const created = sentTo(page, "/api/sessions");
  const run = sentTo(page, `/api/sessions/${id}/runs`);
  await submit(page).click();
  expect(await created).toEqual({ workspace: "research-lab" });
  expect(await run).toMatchObject({
    message: "Read these notes",
    agentId: agentOf("research-lab").id,
    attachments: ["file-notes.txt"],
  });
  await expect.poll(() => pathOf(page)).toBe(`/sessions/${id}`);
  await expect(page.getByText("Read these notes").filter(visible)).toBeVisible();
  // It stays where it was started.
  await expect(select(page, "Research lab")).toBeDisabled();

  // The page it was written on starts empty, with the last choice.
  await page.getByRole("link", { name: "New session" }).click();
  await expect(composer(page)).toHaveValue("");
  await expect(select(page, "Research lab")).toBeEnabled();
  await page.reload();
  await expect(select(page, "Research lab")).toBeEnabled();
});

const agentOf = (workspace: string) =>
  (fixtures[`/api/workspaces/${workspace}/chat/options`] as { managers: { id: string; name: string }[] })
    .managers[0];

test("agents that arrive after another workspace was picked are not offered or sent", async ({ page }) => {
  const releaseAcme = await hold(page, "**/api/workspaces/acme/chat/options");
  const releaseLab = await hold(page, "**/api/workspaces/research-lab/chat/options");
  await page.goto("/sessions");
  await expect(select(page, "Loading agents…")).toBeVisible();
  await pick(page, "Acme", /Research lab/);
  await composer(page).fill("Hello");

  const late = page.waitForResponse("**/api/workspaces/acme/chat/options");
  releaseAcme();
  await (await late).finished();
  // Acme's agents are here, the lab's are not.
  await expect(select(page, "Loading agents…")).toBeVisible();
  await expect(select(page, "Lead")).toHaveCount(0);
  const run = sentTo(page, `/api/sessions/${newSessions["research-lab"]}/runs`);
  await submit(page).click();
  // None is named, so the server takes the lab's default.
  expect(await run).not.toHaveProperty("agentId");
  releaseLab();
});

test("a pick in one workspace doesn't follow to another", async ({ page }) => {
  const lead = agentOf("acme");
  const options = fixtures["/api/workspaces/acme/chat/options"] as object;
  await page.route("**/api/workspaces/acme/chat/options", (route) =>
    route.fulfill({
      json: { ...options, managers: [lead, { ...lead, id: "second", name: "Second", isDefault: false }] },
    })
  );
  await page.goto("/sessions");
  await pick(page, "Lead", /Second/);
  await expect(select(page, "Second")).toBeVisible();
  await pick(page, "Acme", /Research lab/);
  await expect(select(page, "Scholar")).toBeVisible();
  await pick(page, "Research lab", /Acme/);
  await composer(page).fill("Hello");
  const run = sentTo(page, `/api/sessions/${newSessions.acme}/runs`);
  await composer(page).press("Enter");
  // It is Acme's agent either way.
  expect(["second", lead.id]).toContain((await run).agentId);
});

test("two sessions of different workspaces keep their own, both alive", async ({ page }) => {
  await page.goto(`/sessions/${ids.chat}`);
  await expect(select(page, "Lead")).toBeVisible();
  await composer(page).fill("For Acme");
  await page.getByRole("link", { name: /Summarize the scheduling papers/ }).click();
  await expect(select(page, "Scholar")).toBeVisible();
  await expect(select(page, "Research lab")).toBeDisabled();
  await composer(page).fill("For the lab");
  await page.goBack();
  await expect(composer(page)).toHaveValue("For Acme");
  await expect(select(page, "Lead")).toBeVisible();

  const run = sentTo(page, `/api/sessions/${ids.chat}/runs`);
  await composer(page).press("Enter");
  expect(await run).toMatchObject({ message: "For Acme", agentId: agentOf("acme").id });
  await page.goForward();
  await expect(composer(page)).toHaveValue("For the lab");
  const labRun = sentTo(page, `/api/sessions/${ids.lab}/runs`);
  await composer(page).press("Enter");
  expect(await labRun).toMatchObject({ message: "For the lab", agentId: agentOf("research-lab").id });
});

test("a first message to the director is handed to its session", async ({ page }) => {
  await page.goto("/sessions");
  await pick(page, "Acme", /Director/);
  await page.getByRole("button", { name: "Autonomy: Ask first" }).click();
  await page.getByRole("menuitemradio", { name: /Automatic approval/ }).click();
  await composer(page).fill("What is going on?");
  const release = await hold(page, `**/api/sessions/${newSessions.director}`);
  const created = sentTo(page, "/api/sessions");
  await composer(page).press("Enter");
  expect(await created).toEqual({ kind: "director", autonomy: "automatic" });

  // Its page knows whose it is, and what was asked, before it loaded.
  await expect.poll(() => pathOf(page)).toBe(`/sessions/${newSessions.director}`);
  await expect(page.getByText("What is going on?").filter(visible)).toBeVisible();
  await expect(select(page, "Director")).toBeDisabled();
  await expect(page.getByRole("button", { name: "Attach files" }).filter(visible)).toHaveCount(0);
  const run = sentTo(page, `/api/sessions/${newSessions.director}/runs`);
  release();
  const body = await run;
  expect(body).toMatchObject({ message: "What is going on?" });
  expect(body).not.toHaveProperty("agentId");

  // While it works there is nothing to queue: the button stops it.
  const stopped = page.waitForRequest(`**/api/sessions/${newSessions.director}/stop`);
  await page.getByRole("button", { name: "Stop" }).filter(visible).click();
  await stopped;
});

test("a director session changes its autonomy and can't run without a model", async ({ page }) => {
  const { director } = fixtures["/api/director"] as { director: object };
  await page.route("**/api/director", (route) =>
    route.fulfill({
      json: { director: { ...director, issues: [{ level: "error", message: "No runtime" }] } },
    })
  );
  await page.goto(`/sessions/${ids.director}`);
  await expect(page.getByText(/Your director can't run yet/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Toggle session panel" })).toHaveCount(0);
  const saved = page.waitForRequest((request) => request.method() === "PATCH");
  await page.getByRole("button", { name: "Autonomy: Ask first" }).click();
  await page.getByRole("menuitemradio", { name: /Automatic approval/ }).click();
  expect((await saved).postDataJSON()).toEqual({ autonomy: "automatic" });
  await expect(page.getByRole("button", { name: "Autonomy: Automatic approval" })).toBeVisible();
});

test("the director's confirmation card sends its code and leaves the draft", async ({ page }) => {
  const recorded = fixtures[`/api/sessions/${ids.director}`] as { session: { messages: object[] } };
  const output = {
    confirmationRequired: true,
    code: "ABC123",
    action: "DELETE /repos/acme/payments",
    reason: "it deletes a repository",
    workspace: "acme",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  };
  const reply = {
    id: "msg-confirm",
    role: "assistant",
    versions: [""],
    blocks: [
      { id: "call-1", type: "tool", name: "github_api", state: "output-available", input: {}, output: JSON.stringify(output) },
    ],
  };
  await page.route(`**/api/sessions/${ids.director}`, (route) =>
    route.fulfill({
      json: { session: { ...recorded.session, messages: [...recorded.session.messages, reply] } },
    })
  );
  await page.goto(`/sessions/${ids.director}`);
  await expect(page.getByText("Confirm a GitHub call")).toBeVisible();
  await composer(page).fill("A draft");
  const run = sentTo(page, `/api/sessions/${ids.director}/runs`);
  await page.getByRole("button", { name: "Confirm", exact: true }).click();
  expect((await run).message).toMatch(/confirm ABC123/i);
  await expect(composer(page)).toHaveValue("A draft");
});

test("the select works from the keyboard", async ({ page }) => {
  await page.goto("/sessions");
  await composer(page).fill("Stay");
  await select(page, "Acme").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByPlaceholder("Search workspaces...")).toBeFocused();
  await page.keyboard.type("research");
  await expect(page.getByRole("option")).toHaveCount(1);
  await page.keyboard.press("Enter");
  await expect(select(page, "Research lab")).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await expect(page.getByPlaceholder("Search workspaces...")).toHaveCount(0);
  await expect(composer(page)).toHaveValue("Stay");
  expect(pathOf(page)).toBe("/sessions");
});

test("the desktop app's select names no organization", async ({ page, context }) => {
  await page.goto("/sessions");
  await select(page, "Acme").click();
  await expect(page.getByText("Acme Inc", { exact: true })).toBeVisible();
  await setCookies(context, { "mock-mode": "local" });
  await page.reload();
  await select(page, "Acme").click();
  await expect(page.getByRole("option", { name: /Research lab/ })).toBeVisible();
  await expect(page.getByText("Acme Inc", { exact: true })).toHaveCount(0);
});

test("without a workspace there is the director, and one can be created on the spot", async ({ page }) => {
  const [acme] = (fixtures["/api/workspaces"] as { workspaces: object[] }).workspaces;
  let workspaces: object[] = [];
  await page.route("**/api/workspaces", (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: { workspaces } });
    workspaces = [acme];
    return route.fulfill({ status: 201, json: { workspace: acme } });
  });
  let runs = 0;
  page.on("request", (request) => void (request.url().endsWith("/runs") && runs++));
  await page.goto("/sessions");
  await expect(select(page, "Director")).toBeVisible();
  await composer(page).fill("Set this up");
  await pick(page, "Director", "Create workspace");
  await page.getByLabel("Workspace name").fill("Acme");
  await page.getByRole("button", { name: "Create workspace" }).filter(visible).click();
  await expect(select(page, "Acme")).toBeVisible();
  await expect(select(page, "Lead")).toBeVisible();
  // Submitting the dialog didn't submit the composer around it.
  await expect(composer(page)).toHaveValue("Set this up");
  expect(runs).toBe(0);
  expect(pathOf(page)).toBe("/sessions");
});

test("a workspace created from the overview starts with a session in it", async ({ page }) => {
  const list = (fixtures["/api/workspaces"] as { workspaces: Record<string, unknown>[] }).workspaces;
  const created = { ...list[1], id: "new-id", name: "Initech", slug: "initech" };
  let workspaces = list;
  await page.route("**/api/workspaces", (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: { workspaces } });
    workspaces = [...list, created];
    return route.fulfill({ status: 201, json: { workspace: created } });
  });
  await page.route("**/api/workspaces/initech/chat/options", (route) =>
    route.fulfill({ json: { managers: [], files: { maxBytes: 1, maxPerMessage: 1 } } })
  );
  // The new session page is alive already, with another choice.
  await page.goto("/sessions");
  await expect(select(page, "Acme")).toBeVisible();
  await page.getByRole("link", { name: "Overview", exact: true }).click();
  await page.getByRole("button", { name: "Create workspace" }).click();
  await page.getByLabel("Workspace name").fill("Initech");
  await page.getByRole("dialog").getByRole("button", { name: "Create workspace" }).click();
  await expect.poll(() => pathOf(page)).toBe("/sessions");
  await expect(select(page, "Initech")).toBeVisible();

  // It has no agent that can run yet.
  await composer(page).fill("Hello");
  await expect(submit(page)).toBeDisabled();
  await expect(page.getByRole("link", { name: "Set one up in Agents" })).toHaveAttribute("href", "/initech/agents");
});

test.describe("a workspace the user lost", () => {
  test.use({ allowed: [/404/] });

  test("isn't replaced by another for a message being written", async ({ page }) => {
    let { workspaces } = fixtures["/api/workspaces"] as { workspaces: { slug: string }[] };
    await page.route("**/api/workspaces", (route) => route.fulfill({ json: { workspaces } }));
    await page.goto("/sessions");
    await composer(page).fill("For Acme only");
    await expect(select(page, "Lead")).toBeVisible();
    workspaces = workspaces.filter(({ slug }) => slug !== "acme");
    await page.route("**/api/sessions", (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 404, json: { error: "Workspace not found" } })
        : route.fallback()
    );
    await composer(page).press("Enter");
    await expect(page.getByText("Workspace not found")).toBeVisible();
    await expect(select(page, "Select a workspace")).toBeVisible();
    await expect(composer(page)).toHaveValue("For Acme only");
    await expect(submit(page)).toBeDisabled();
  });

  test("its session says it can't be opened", async ({ page }) => {
    await page.route(`**/api/sessions/${ids.chat}`, (route) =>
      route.fulfill({ status: 404, json: { error: "Session not found" } })
    );
    await page.goto(`/sessions/${ids.chat}`);
    await expect(page.getByText("Session not found")).toBeVisible();
    await page.getByRole("link", { name: "Start a new session" }).click();
    await expect(composer(page)).toBeVisible();
  });

  test("a task that isn't there says so", async ({ page }) => {
    await page.goto("/tasks/3f0d5a52-0000-4000-8000-000000000000");
    await expect(page.getByText("Task not found")).toBeVisible();
  });
});

test("all sessions are filtered, and only the shown ones are archived", async ({ page }) => {
  await page.goto("/sessions/all");
  const main = page.getByRole("main").filter(visible);
  await expect(main.getByRole("listitem")).toHaveCount(6);
  await main.getByLabel(/Select "Compare queue/).check();
  await main.getByRole("button", { name: "All sessions" }).click();
  await page.getByRole("option", { name: /Research lab/ }).click();
  await expect(main.getByRole("listitem")).toHaveCount(1);
  await main.getByRole("button", { name: "Research lab" }).click();
  await page.getByRole("option", { name: /Director/ }).click();
  await expect(main.getByRole("listitem")).toContainText("What is Acme working on?");
  await main.getByLabel("Select all").check();
  const sent = sentTo(page, "/api/sessions/bulk");
  const { sessions } = fixtures["/api/sessions"] as { sessions: Listed[] };
  const left = { sessions: sessions.filter(({ id }) => id !== ids.director) };
  await page.route("**/api/sessions?*", (route) =>
    route.fulfill({ json: sessionList(new URL(route.request().url()).searchParams, left) })
  );
  await main.getByRole("button", { name: "Archive selected" }).click();
  expect(await sent).toEqual({ action: "archive", ids: [ids.director] });
  await main.getByRole("button", { name: "Director" }).click();
  await page.getByRole("option", { name: "All sessions" }).click();
  await expect(main.getByRole("listitem")).toHaveCount(5);
});

test("a transcript names its workspace and the agent that wrote it", async ({ page }) => {
  const { session } = fixtures[`/api/sessions/${ids.lab}`] as {
    session: { agent: { manager: object }; workspace: object };
  };
  const agent = { ...session.agent, manager: { ...session.agent.manager, name: "Researcher" } };
  const parent = { sessionId: ids.chat, title: "The manager's session", subagentId: "s" };
  const kinds = [
    { kind: "subagent", title: "Researcher: Compare SDK pricing", parent },
    { kind: "workflow", title: "Nightly report" },
  ];
  for (const kind of kinds) {
    await page.route(`**/api/sessions/${ids.lab}`, (route) =>
      route.fulfill({ json: { session: { ...session, ...kind, agent } } })
    );
    // Not in the sidebar's list: it has no transcripts.
    await page.route("**/api/sessions?*", (route) => route.fulfill({ json: { sessions: [] } }));
    await page.goto(`/sessions/${ids.lab}`);
    const header = page.locator("main:visible header");
    await expect(header).toContainText(kind.title.split(": ").at(-1)!);
    await expect(header.getByTitle("Research lab")).toBeVisible();
    await expect(header.getByText("Researcher", { exact: true })).toBeVisible();
    // The workspace's manager, who would reply in a chat.
    await expect(header).not.toContainText("Scholar");
  }
});

test("a workflow's conversation takes its executor's messages, and no one else's", async ({ page }) => {
  const { session } = fixtures[`/api/sessions/${ids.lab}`] as {
    session: { agent: { manager: object } };
  };
  const agent = { ...session.agent, manager: { ...session.agent.manager, name: "Researcher" } };
  const show = async (more: object) => {
    await page.route(`**/api/sessions/${ids.lab}`, (route) =>
      route.fulfill({ json: { session: { ...session, kind: "workflow", title: "Nightly report", agent, ...more } } })
    );
    await page.goto(`/sessions/${ids.lab}`);
  };
  const main = page.getByRole("main").filter(visible);

  await show({});
  // The node's own agent goes on with it: no manager is named.
  const sent = sentTo(page, `/api/sessions/${ids.lab}/runs`);
  await main.getByRole("textbox").fill("And last week?");
  await main.getByRole("textbox").press("Enter");
  const body = (await sent) as { message: string; agentId?: string };
  expect(body.message).toBe("And last week?");
  expect(body.agentId).toBeUndefined();

  await show({ readOnly: true });
  await expect(main.getByText("only they can write here")).toBeVisible();
  await expect(main.getByRole("textbox")).toHaveCount(0);
});

test("the panel adds up what every run used, and breaks it down", async ({ page }) => {
  const { session } = fixtures[`/api/sessions/${ids.subagents}`] as {
    session: { subagents: { title: string; sessionId: string }[] };
  };
  const run = (id: string, minutes: number, more: object = {}) => ({
    id,
    status: "completed",
    trigger: "user",
    agentName: "Coordinator",
    model: "Claude Opus 5.6",
    runtime: "Claude Agent SDK",
    createdAt: "2026-12-01T10:00:00.000Z",
    startedAt: "2026-12-01T10:00:00.000Z",
    finishedAt: new Date(Date.parse("2026-12-01T10:00:00.000Z") + minutes * 60_000).toISOString(),
    ...more,
  });
  const tokens = (input: number, cacheRead: number, cacheWrite: number, output: number) => ({
    input,
    cacheRead,
    cacheWrite,
    output,
  });
  const [first, second] = session.subagents;
  const json = {
    session: {
      ...session,
      runs: [
        run("a", 2, { tokens: tokens(10_000, 800_000, 60_000, 30_000), costUsd: 1.25, context: { tokens: 170_000, window: 200_000 } }),
        // The window comes from the run before.
        run("b", 3, { tokens: tokens(5_000, 100_000, 25_000, 20_000), costUsd: 0.5, status: "failed", context: { tokens: 84_200 }, compactions: 1 }),
        run("c", 1, { trigger: "wake", status: "cancelled" }),
      ],
      subagents: [
        { ...first, runs: [run("d", 50, { tokens: tokens(0, 1_950_000, 0, 50_000), costUsd: 4, trigger: "subagent", context: { tokens: 900_000, window: 1_000_000 } })] },
        {
          ...second,
          runs: [
            run("e", 10, { tokens: tokens(400, 0, 0, 100), trigger: "subagent", status: "failed" }),
            run("f", 5, { tokens: tokens(1_000, 0, 0, 500), costUsd: 0.0125, trigger: "subagent", context: { tokens: 1_500 } }),
          ],
        },
      ],
    },
  };
  await page.route(`**/api/sessions/${ids.subagents}`, (route) => route.fulfill({ json }));
  await page.goto(`/sessions/${ids.subagents}`);

  const panel = page.getByRole("complementary", { name: "Session details" }).filter(visible);
  const total = (label: string) => panel.locator("dl > div").filter({ hasText: label }).locator("dd");
  await expect(total("Tokens")).toHaveText("3.05M");
  await expect(total("Cost")).toHaveText("$5.76");
  await expect(total("Elapsed")).toHaveText("1h 11m");
  await expect(total("Input")).toHaveText("16.4k");
  await expect(total("Cache write")).toHaveText("85.0k");
  await expect(total("Cache read")).toHaveText("2.85M");
  await expect(total("Output")).toHaveText("100.6k");
  await expect(panel.getByText("84.2k / 200.0k · 42%")).toBeVisible();
  await expect(panel.getByRole("meter", { name: "Manager's context" })).toHaveAttribute("aria-valuenow", "42");
  await expect(panel.getByText("Compacted once")).toBeVisible();
  await expect(panel.getByText("Nearly full")).toHaveCount(0);
  await expect(panel.getByRole("listitem").filter({ hasText: first.title })).toContainText("Context 90%");
  await expect(panel.getByRole("listitem").filter({ hasText: second.title })).toContainText("Context 1.5k");
  await expect(panel.getByRole("row", { name: "Manager" })).toHaveText("Manager1.05M$1.756m 00s");
  await expect(panel.getByRole("row", { name: "Subagents" })).toHaveText("Subagents2.00M$4.011h 05m");
  await expect(panel.getByRole("listitem").filter({ hasText: second.title })).toContainText("2.0k · $0.0125");

  await panel.getByRole("button", { name: "Breakdown" }).click();
  const dialog = page.getByRole("dialog", { name: "Usage breakdown" });
  const row = (name: RegExp) => dialog.getByRole("row", { name });
  await expect(row(/^Manager \(3\)/)).toContainText("1.05M$1.756m 00s");
  await expect(row(/^1 ?Message/)).toContainText("Done170.0k85% of 200.0k10.0k60.0k800.0k30.0k900.0k$1.252m 00s");
  await expect(row(/^2 ?Message/)).toContainText("Failed84.2kcompacted 1×5.0k25.0k100.0k20.0k150.0k$0.50003m 00s");
  await expect(row(/^3 ?Subagent reports/)).toContainText("Stopped———————1m 00s");
  await expect(row(/^Subagents \(2\)/)).toContainText("2.00M$4.011h 05m");
  await expect(row(/attempt 1/)).toContainText("Failed—40000100500—10m 00s");
  await expect(row(/attempt 2/)).toContainText("1.5k$0.01255m 00s");
  await expect(row(/^Total/)).toContainText("3.05M$5.761h 11m");
  await expect(dialog.getByText("The cost of 1 run isn't known, so the total leaves it out.")).toBeVisible();
  await dialog.getByRole("link", { name: first.title }).click();
  expect(pathOf(page)).toBe(`/sessions/${first.sessionId}`);
});

test("the panel says when the session's context is nearly full", async ({ page }) => {
  const recorded = fixtures[`/api/sessions/${ids.lab}`] as { session: object };
  const run = {
    id: "a",
    status: "completed",
    trigger: "user",
    createdAt: "2026-12-01T10:00:00.000Z",
    context: { tokens: 170_000, window: 200_000 },
  };
  await page.route(`**/api/sessions/${ids.lab}`, (route) =>
    route.fulfill({ json: { session: { ...recorded.session, runs: [run], subagents: [] } } })
  );
  await page.goto(`/sessions/${ids.lab}`);
  const panel = page.getByRole("complementary", { name: "Session details" }).filter(visible);
  await expect(panel.getByRole("meter", { name: "Context" })).toHaveAttribute("aria-valuenow", "85");
  await expect(panel.getByText("Nearly full")).toBeVisible();
  await expect(panel.getByText("Compacted")).toHaveCount(0);
});

test("a session shows which workers its manager saw and where it put its subagents", async ({ page }) => {
  const { session } = fixtures[`/api/sessions/${ids.subagents}`] as { session: { subagents: { title: string }[]; messages: object[] } };
  const [first, second] = session.subagents;
  const machine = { runsIn: "container", memory: { perSessionGb: null }, cpu: { perSession: null } };
  const tools = [
    {
      name: "list_workers",
      output: {
        workspace: { sessionsRunning: 3, sessionsWaiting: 0 },
        workers: [
          { ...machine, name: "gpu-box", available: true, priority: 10, sessions: { running: 2, inThisWorkspace: 1, max: 4, free: 2 }, gpu: { usable: true } },
          { ...machine, name: "local", available: false, why: "It is turned off.", priority: 0, sessions: { running: 0, inThisWorkspace: 0, max: 4, free: 4 }, gpu: { usable: false } },
        ],
      },
    },
    {
      name: "spawn_subagents",
      output: {
        batchId: "b",
        subagents: [
          { id: "1", sessionId: "1", agent: "Developer", title: "Train it", task: null, worker: "gpu-box" },
          { id: "2", sessionId: "2", agent: "Reviewer", title: "Read it", task: null },
        ],
      },
    },
  ].map(({ name, output }) => ({ id: name, name, input: {}, state: "output-available", output: JSON.stringify(output) }));
  const message = { id: "msg-w", role: "assistant", versions: ["Started."], blocks: tools.map((tool) => ({ ...tool, type: "tool" })), tools };
  const json = {
    session: { ...session, messages: [session.messages[0], message], subagents: [{ ...first, worker: "gpu-box" }, { ...second, worker: "local" }] },
  };
  await page.route(`**/api/sessions/${ids.subagents}`, (route) => route.fulfill({ json }));
  await page.goto(`/sessions/${ids.subagents}`);

  await expect(page.getByText("Looked at 2 workers").filter(visible)).toBeVisible();
  await expect(page.getByText("gpu-box: 2 of 4 slots in use · GPU · priority 10").filter(visible)).toBeVisible();
  await expect(page.getByText("Built-in worker: It is turned off.").filter(visible)).toBeVisible();
  await expect(page.getByText("Developer: Train it · on gpu-box").filter(visible)).toBeVisible();
  await expect(page.getByText("Reviewer: Read it", { exact: true }).filter(visible)).toBeVisible();

  const panel = page.getByRole("complementary", { name: "Session details" }).filter(visible);
  const row = (title: string) => panel.getByRole("listitem").filter({ hasText: title });
  await expect(row(first.title).getByTitle("The worker its manager chose for it")).toHaveText("gpu-box");
  await expect(row(second.title).getByTitle("The worker its manager chose for it")).toHaveText("Built-in worker");
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
});

test("links to a session in an agent's message open in the app", async ({ page }) => {
  const recorded = fixtures[`/api/sessions/${ids.lab}`] as { session: { messages: object[] } };
  const text = `See [the audit](/sessions/${ids.subagents}) and [the task](/tasks/${ids.task}).`;
  await page.route(`**/api/sessions/${ids.lab}`, (route) =>
    route.fulfill({
      json: {
        session: {
          ...recorded.session,
          messages: [{ id: "linked", role: "assistant", versions: [text], blocks: [{ id: "b", type: "text", text }] }],
        },
      },
    })
  );
  await page.goto(`/sessions/${ids.lab}`);
  await page.getByRole("link", { name: "the task" }).click();
  await expect.poll(() => pathOf(page)).toBe(`/tasks/${ids.task}`);
});

test("each item of the inbox is notified once, wherever the user is", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("apex.inbox.notifications", "on");
    const shown: { title: string; onclick?: () => void }[] = [];
    class Fake {
      static permission = "granted";
      onclick?: () => void;
      constructor(readonly title: string) {
        shown.push(this);
      }
      close() {}
    }
    Object.assign(window, { Notification: Fake, shown });
  });
  const inbox = fixtures["/api/inbox"] as { items: Record<string, unknown>[]; counts: object };
  const lab = "55e39b1d-8f83-43b5-87b4-d91614a5cf92";
  let arrived = false;
  await page.route("**/api/inbox", (route) =>
    route.fulfill({
      json: arrived
        ? {
            items: [
              { ...inbox.items[0], id: "lab-1", title: "News from the lab", workspace: { id: lab, name: "Research lab", slug: "research-lab" } },
              ...inbox.items,
            ],
            unread: 6,
            counts: { ...inbox.counts, [lab]: 1 },
          }
        : inbox,
    })
  );
  const titles = () =>
    page.evaluate(() => (window as unknown as { shown: { title: string }[] }).shown.map((n) => n.title));
  const read = async () => {
    const answer = page.waitForResponse("**/api/inbox");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await (await answer).finished();
  };

  // Settings have no sidebar, and a page of another workspace isn't the item's.
  const first = page.waitForResponse("**/api/inbox");
  await page.goto("/settings/account");
  await expect(page.getByText("ada@example.com")).toBeVisible();
  // What is there at first isn't news.
  await (await first).finished();
  expect(await titles()).toEqual([]);
  arrived = true;
  await read();
  await expect.poll(titles).toEqual(["News from the lab"]);
  await page.getByRole("link", { name: "Back to app" }).click();
  await expect(page.getByRole("link", { name: "Inbox 6 unread" })).toBeVisible();
  await openWorkspace(page, "Acme");
  await expect(page.getByText("Add dark mode to invoices")).toBeVisible();
  await read();
  expect(await titles()).toEqual(["News from the lab"]);

  await page.evaluate(() => (window as unknown as { shown: { onclick?: () => void }[] }).shown[0].onclick?.());
  await expect.poll(() => new URL(page.url()).pathname + new URL(page.url()).search).toBe("/inbox?item=lab-1");
  await expect(page.getByRole("article").getByRole("heading", { name: "News from the lab" })).toBeVisible();
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the sidebar opens over the page, and the composer fits", async ({ page }) => {
    const { workspaces } = fixtures["/api/workspaces"] as { workspaces: object[] };
    const long = "The workspace with the very long name of the platform team";
    await page.route("**/api/workspaces", (route) =>
      route.fulfill({ json: { workspaces: [{ ...workspaces[0], name: long }, workspaces[1]] } })
    );
    await page.goto("/sessions");
    await expect(select(page, long)).toBeVisible();
    await expect(submit(page)).toBeInViewport({ ratio: 1 });
    await expect(select(page, "Lead")).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

    await page.getByRole("button", { name: "Open sidebar" }).filter(visible).click();
    const drawer = page.getByRole("complementary").filter({ hasText: "ApexBuild" }).filter(visible);
    await expect(drawer).toBeInViewport();
    await drawer.getByRole("link", { name: /Summarize the scheduling papers/ }).click();
    await expect(page.getByText(/work stealing beats/)).toBeVisible();
    await expect(drawer).not.toBeInViewport();
  });
});

test("a message written before the workspaces and agents have loaded goes out", async ({ page }) => {
  const workspaces = await hold(page, "**/api/workspaces");
  const options = await hold(page, "**/api/workspaces/*/chat/options");
  const created = sentTo(page, "/api/sessions");
  await page.goto("/sessions", { waitUntil: "commit" });
  setTimeout(workspaces, 1_000);
  await composer(page).fill("Hello");
  await composer(page).press("Enter");
  expect(await created).toMatchObject({ workspace: "acme" });
  options();
});

test("a list read before a session was archived doesn't bring it back", async ({ page }) => {
  await page.goto("/sessions/all");
  const main = page.getByRole("main").filter(visible);
  await expect(main.getByRole("listitem")).toHaveCount(6);

  // Showing the page reads the list again. That answer is from before the archive.
  const id = (fixtures["/api/sessions"] as { sessions: { id: string; title: string }[] }).sessions
    .find(({ title }) => title.startsWith("Compare queue"))!.id;
  let reads = 0;
  let archived = false;
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/sessions?limit=*", async (route) => {
    reads += 1;
    const { sessions } = fixtures["/api/sessions"] as { sessions: { id: string }[] };
    const shown = archived ? sessions.filter((session) => session.id !== id) : sessions;
    const json = { sessions: shown, total: shown.length };
    if (reads === 1) await released;
    await route.fulfill({ json });
  });
  await page.getByRole("link", { name: "Overview", exact: true }).click();
  await expect(page.getByText("Workspace activity")).toBeVisible();
  await page.goBack();
  await expect.poll(() => reads).toBeGreaterThan(0);

  await main.getByLabel(/Select "Compare queue/).check();
  archived = true;
  await main.getByRole("button", { name: "Archive selected" }).click();
  await expect(main.getByRole("listitem")).toHaveCount(5);
  release();
  await page.waitForTimeout(300);
  await expect(main.getByRole("listitem")).toHaveCount(5);
});

test("a first message goes out without taking a user who left along", async ({ page }) => {
  await page.goto("/sessions");
  await expect(select(page, "Lead")).toBeVisible();
  await composer(page).fill("Read these notes");
  await page.locator('input[type="file"]').first().setInputFiles({
    name: "notes.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("notes"),
  });
  const release = await hold(page, `**/api/sessions/${newSessions.acme}/files**`);
  const run = sentTo(page, `/api/sessions/${newSessions.acme}/runs`);
  const uploading = page.waitForRequest(/\/files\?/);
  await submit(page).click();
  await uploading;
  await page.getByRole("link", { name: "Knowledge", exact: true }).click();
  await expect(page.getByText("Manager / worker knowledge")).toBeVisible();
  release();
  expect(await run).toMatchObject({ message: "Read these notes", attachments: ["file-notes.txt"] });
  await page.waitForTimeout(300);
  expect(pathOf(page)).toBe("/knowledge");

  // The page it was written on is ready for the next one.
  await page.getByRole("link", { name: "New session", exact: true }).click();
  await expect(composer(page)).toHaveValue("");
  await expect(page.getByRole("main").filter(visible)).not.toContainText("Read these notes");
  await expect(page.getByText("notes.txt").filter(visible)).toHaveCount(0);
});

test("a message being written stays, however many pages are read meanwhile", async ({ page }) => {
  const sidebar = page.getByRole("complementary").filter(visible).first();
  const back = async () => {
    await sidebar.getByRole("link", { name: "New session", exact: true }).click();
    await expect.poll(() => pathOf(page)).toBe("/sessions");
    await expect(composer(page)).toHaveValue("A half-written message");
  };
  await page.goto("/sessions");
  await composer(page).fill("A half-written message");

  // The account's other sections.
  for (const name of ["Overview", "Tasks", "Knowledge"]) {
    await sidebar.getByRole("link", { name, exact: true }).click();
    await expect(composer(page)).toHaveCount(0);
  }
  await back();

  // Other sessions.
  for (const title of ["Audit the invoice", "Retry failed", "Plan the SDK"]) {
    await sidebar.getByRole("link", { name: new RegExp(title) }).click();
    await expect(page.getByRole("heading", { name: new RegExp(title) }).filter(visible)).toBeVisible();
  }
  await sidebar.getByRole("link", { name: "New session" }).click();
  await expect(composer(page)).toHaveValue("A half-written message");

  // Workspaces one after another, and the settings.
  await sidebar.getByRole("link", { name: "Overview", exact: true }).click();
  await openWorkspace(page, "Acme");
  await page.getByRole("button", { name: "Acme, switch workspace" }).click();
  await page.getByRole("menuitem", { name: /Research lab/ }).click();
  await expect(page.getByRole("button", { name: "Research lab, switch workspace" })).toBeVisible();
  await page.getByRole("button", { name: /account menu$/ }).filter(visible).click();
  await page.getByRole("menuitem", { name: "Account settings" }).click();
  await expect.poll(() => pathOf(page)).toBe("/settings/account");
  await page.goBack();
  await page.getByRole("link", { name: "Account home" }).filter(visible).click();
  await back();
});
