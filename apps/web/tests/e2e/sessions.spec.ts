// Chats with real runs: the worker starts a runner process for each, which
// plays the script in the prompt.
import { readFile } from "node:fs/promises";

import type { Page } from "@playwright/test";

import { composer, expect, gate, pathOf, say, script, test } from "./app.ts";

const reply = (page: Page, text: string) =>
  page.locator(".is-assistant").getByText(text, { exact: true }).filter({ visible: true });
const sidebar = (page: Page) => page.getByRole("complementary").first();
const working = (page: Page) => page.getByRole("button", { name: "Stop", exact: true });

test.beforeEach(async ({ ada, team }) => {
  await ada.api.agent(team.slug, "Manager");
});

test("a reply streams in, with thinking and a tool call, and survives a reload in the middle", async ({
  ada: { page },
  server,
}) => {
  const second = gate(server);
  await page.goto("/sessions");
  await expect(page.getByText("How can I help you today?")).toBeVisible();
  await expect(page).toHaveTitle("New session · ApexBuild");
  await say(
    page,
    script(
      { title: "Plan the launch" },
      { thinking: "Let me look at the board first." },
      { tool: "list_tasks", input: {} },
      { reply: "First part." },
      second.step,
      { reply: "Second part." }
    )
  );
  await expect(page).toHaveURL(/\/sessions\/[0-9a-f-]{36}$/);
  await expect(reply(page, "First part.")).toBeVisible();
  await expect(working(page)).toBeVisible();
  await expect(reply(page, "Second part.")).toHaveCount(0);
  // The tab has the title the reply gave it.
  await expect(page).toHaveTitle("Plan the launch · ApexBuild");

  await page.reload();
  await expect(reply(page, "First part.")).toBeVisible();
  await expect(working(page)).toBeVisible();
  await second.open();
  await expect(reply(page, "Second part.")).toBeVisible();
  await expect(reply(page, "First part.")).toHaveCount(1);
  await expect(working(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: /thought/i })).toBeVisible();
  await expect(sidebar(page).getByRole("link", { name: "Plan the launch" })).toBeVisible();
  await expect(page.getByRole("complementary", { name: "Session details" })).toContainText("Done");
});

test("the overview shows the worker at work on a session, until it ends", async ({ ada: { page }, server }) => {
  const end = gate(server);
  await page.goto("/sessions");
  await say(page, script({ title: "Tidy the shelves" }, { reply: "On it." }, end.step, { reply: "Tidied." }));
  await expect(reply(page, "On it.")).toBeVisible();
  await page.getByRole("link", { name: "Overview", exact: true }).click();
  const workers = page.getByRole("region", { name: "Workers" });
  const worker = workers.getByRole("listitem").first();
  // With the numbers of the machine this test runs on. The heartbeats bring them.
  await expect(workers.getByRole("meter", { name: "CPU" })).toBeVisible({ timeout: 20_000 });
  if (process.platform !== "darwin") await expect(workers.getByRole("meter", { name: "Memory" })).toBeVisible();
  await worker.click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("link", { name: "Tidy the shelves" }).click();
  await end.open();
  await expect(reply(page, "Tidied.")).toBeVisible();
  await page.getByRole("link", { name: "Overview", exact: true }).click();
  await worker.click();
  await expect(dialog).toContainText("No sessions right now.");
});

test("attachments go up with a message and come back from the agent", async ({ ada: { page, context } }) => {
  await page.goto("/sessions");
  await page.locator("input[type=file]").setInputFiles([
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("the notes\n") },
    {
      name: "dot.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64"
      ),
    },
    { name: "wrong.txt", mimeType: "text/plain", buffer: Buffer.from("not this") },
  ]);
  await page.getByRole("button", { name: "Remove wrong.txt" }).click();
  await say(page, script({ tool: "send_file", input: { path: "attachments/notes.txt" } }, { reply: "Here it is." }));

  await expect(reply(page, "Here it is.")).toBeVisible();
  const download = page.locator(".is-assistant").getByRole("link", { name: "Download notes.txt" });
  const [file] = await Promise.all([page.waitForEvent("download"), download.click()]);
  expect(file.suggestedFilename()).toBe("notes.txt");
  expect(await readFile(await file.path(), "utf8")).toBe("the notes\n");

  await page.getByRole("button", { name: "View dot.png" }).click();
  await expect(page.getByRole("dialog").getByRole("img", { name: "dot.png" })).toBeVisible();
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.getByRole("dialog").getByRole("button", { name: "Copy image" }).click();
  await expect(page.getByRole("dialog").getByRole("button", { name: "Copied" })).toBeVisible();
  const copied = await page.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    const { width, height } = await createImageBitmap(await item.getType("image/png"));
    return { width, height };
  });
  expect(copied).toEqual({ width: 1, height: 1 });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText("wrong.txt")).toHaveCount(0);
});

test("messages queue during a run, one is taken back, and stopping starts the next", async ({
  ada: { page },
}) => {
  await page.goto("/sessions");
  await say(page, script({ reply: "Working on it." }, { sleep: 60_000 }, { reply: "Never said." }));
  await expect(reply(page, "Working on it.")).toBeVisible();

  await say(page, script({ reply: "Answer to the second." }));
  await expect(page.getByText("1 message queued")).toBeVisible();
  await say(page, "Forget this one");
  await expect(page.getByText("2 messages queued")).toBeVisible();
  await page.getByRole("button", { name: 'Remove "Forget this one" from the queue' }).click();
  await expect(page.getByText("1 message queued")).toBeVisible();

  await working(page).click();
  await expect(reply(page, "Answer to the second.")).toBeVisible();
  await expect(page.getByText("message queued")).toHaveCount(0);
  await expect(reply(page, "Never said.")).toHaveCount(0);
  await expect(working(page)).toHaveCount(0);
});

test("a message sent with Ctrl+Enter is read in the middle of the reply", async ({ ada: { page }, server }) => {
  const end = gate(server);
  await page.goto("/sessions");
  await say(page, script(
    { reply: "Working on it." },
    { waitForMessage: true },
    { shell: "cat attachments/blue.txt" },
    end.step,
    { reply: "All done." }
  ));
  await expect(reply(page, "Working on it.")).toBeVisible();
  await expect(page.getByText("to send to the agent now")).toBeVisible();

  // This one waits for the reply to end; the next doesn't.
  await say(page, script({ reply: "Answer to the queued one." }));
  await expect(page.getByText("1 message queued")).toBeVisible();
  await page.getByRole("main").getByLabel("Upload files").setInputFiles([
    { name: "blue.txt", mimeType: "text/plain", buffer: Buffer.from("a deep blue\n") },
  ]);
  await expect(page.getByRole("button", { name: "Remove blue.txt" })).toBeVisible();
  await composer(page).fill("Use the blue in this file");
  await composer(page).press("Control+Enter");
  await expect(composer(page)).toHaveValue("");
  await expect(reply(page, "Read: Use the blue in this file")).toBeVisible();
  await expect(reply(page, "a deep blue")).toBeVisible();
  await expect(working(page), "it is the same reply").toBeVisible();
  await expect(page.getByText("1 message queued")).toBeVisible();

  await end.open();
  await expect(reply(page, "Answer to the queued one.")).toBeVisible();
  await expect(working(page)).toHaveCount(0);
  await page.reload();
  await expect(reply(page, "Answer to the queued one.")).toBeVisible();
  const order = await page.locator(".is-assistant").filter({ visible: true }).allInnerTexts();
  expect(order.map((text) => /Working on it|a deep blue|Answer to the queued one/.exec(text)?.[0])).toEqual([
    "Working on it",
    "a deep blue",
    "Answer to the queued one",
  ]);
  expect(order[1]).toContain("All done.");
  await expect(page.locator(".is-user").filter({ visible: true })).toHaveCount(3);
});

test("queued messages are sent to the agent that is replying", async ({ ada: { page }, server }) => {
  const read = gate(server);
  const end = gate(server);
  await page.goto("/sessions");
  await say(page, script({ reply: "Working on it." }, read.step, { sleep: 100 }, end.step, { reply: "All done." }));
  await expect(reply(page, "Working on it.")).toBeVisible();
  for (const text of ["One", "Two", "Three"]) {
    await say(page, text);
    await expect(page.getByRole("button", { name: `Send "${text}" now` })).toBeVisible();
  }

  // The agent is busy: the message shows as sent until it reads it.
  await page.getByRole("button", { name: 'Send "Two" now' }).click();
  await expect(page.getByText("Sent to the agent")).toBeVisible();
  await expect(page.getByText("2 messages queued")).toBeVisible();
  await expect(page.getByRole("button", { name: 'Remove "Two" from the queue' })).toHaveCount(0);
  await read.open();
  await expect(reply(page, "Read: Two")).toBeVisible();
  await expect(page.getByText("Sent to the agent")).toHaveCount(0);

  // With nothing written, Ctrl+Enter sends the others.
  await composer(page).press("Control+Enter");
  await expect(page.getByText("Sent to the agent")).toBeVisible();
  await expect(page.getByText("messages queued")).toHaveCount(0);
  await end.open();
  await expect(reply(page, "Read: One")).toBeVisible();
  await expect(reply(page, "Read: Three")).toBeVisible();
  await expect(reply(page, "All done.")).toBeVisible();
  await expect(working(page)).toHaveCount(0);

  // Without a reply in progress it is a message like any other.
  await composer(page).fill(script({ reply: "Hello again." }));
  await composer(page).press("Control+Enter");
  await expect(reply(page, "Hello again.")).toBeVisible();
});

test("a failed reply says why, and regenerating it works", async ({ ada: { page } }) => {
  await page.goto("/sessions");
  await say(page, script({ reply: "I'll try." }, { errorUnlessRetry: "The model is overloaded." }, { reply: "Done now." }));
  await expect(page.getByRole("alert")).toContainText("The model is overloaded.");
  await expect(reply(page, "I'll try.")).toBeVisible();

  await say(page, script({ reply: "Hello again." }));
  await expect(reply(page, "Hello again.")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.getByRole("button", { name: "Regenerate" }).click();
  await expect(reply(page, "Hello again.")).toHaveCount(0);
  await expect(reply(page, "Hello again.")).toHaveCount(1);
  await expect(working(page)).toHaveCount(0);
});

test("two browsers follow one session", async ({ ada, server }) => {
  const three = gate(server);
  const { page } = ada;
  await page.goto("/sessions");
  await say(page, script({ title: "Shared" }, { reply: "One." }));
  await expect(reply(page, "One.")).toBeVisible();
  const second = await ada.context.newPage();
  await second.goto(pathOf(page));
  await expect(reply(second, "One.")).toBeVisible();

  await say(second, script({ reply: "Two." }, three.step, { reply: "Three." }));
  await expect(reply(page, "Two.")).toBeVisible();
  await expect(working(page)).toBeVisible();
  await say(page, script({ reply: "Four." }));
  await expect(second.getByText("1 message queued")).toBeVisible();
  await three.open();
  for (const tab of [page, second]) {
    await expect(reply(tab, "Three.")).toHaveCount(1);
    await expect(reply(tab, "Four.")).toHaveCount(1);
  }
});

test("subagents work in parallel and report to their manager", async ({ ada, team }) => {
  const { page, api } = ada;
  await api.agent(team.slug, "Reader", "worker");
  const task = (title: string, ...steps: Parameters<typeof script>) => ({
    agent: "Reader",
    title,
    prompt: script(...steps),
  });
  await page.goto("/sessions");
  await say(
    page,
    script(
      { title: "Read everything" },
      {
        tool: "spawn_subagents",
        input: {
          subagents: [
            task("Read the docs", { reply: "The docs are fine." }),
            task("Read the code", { sleep: 1500 }, { error: "Couldn't open the code." }),
          ],
        },
      },
      { reply: "Both are on it." }
    )
  );
  await expect(reply(page, "Both are on it.")).toBeVisible();
  const panel = page.getByRole("complementary", { name: "Session details" });
  await expect(panel).toContainText("Read the docs");
  await expect(panel).toContainText("2/2");
  // The report wakes the manager, which has no script for it.
  await expect(page.getByText(/subagents? (finished|failed)/).first()).toBeVisible();
  await expect(page.getByText("Couldn't open the code.").first()).toBeVisible();
  await expect(reply(page, "Scripted agent: no script found in the prompt.").last()).toBeVisible();

  await panel.getByRole("link", { name: /Read the docs/ }).click();
  await expect(reply(page, "The docs are fine.")).toBeVisible();
  await expect(page.getByText("This subagent transcript is read-only.")).toBeVisible();
  await expect(composer(page)).toHaveCount(0);
  await page.getByRole("link", { name: "Return to the manager session" }).click();
  await expect(reply(page, "Both are on it.")).toBeVisible();
});

test("the session's usage adds up over its messages and subagents", async ({ ada, team }) => {
  const { page, api } = ada;
  await api.agent(team.slug, "Reader", "worker");
  const input = (tokens: number) => ({ input: tokens, cacheRead: 0, cacheWrite: 0, output: 0 });
  await page.goto("/sessions");
  await say(page, script({ title: "Count" }, { usage: { tokens: input(1200), costUsd: 0.5, context: { tokens: 1200, window: 10_000 } } }, { reply: "One." }));
  const panel = page.getByRole("complementary", { name: "Session details" });
  const total = (label: string) => panel.locator("dl > div").filter({ hasText: label }).locator("dd");
  await expect(reply(page, "One.")).toBeVisible();
  await expect(total("Tokens")).toHaveText("1.2k");
  await expect(total("Cost")).toHaveText("$0.5000");
  await expect(panel.getByText("1.2k / 10.0k · 12%")).toBeVisible();

  // The page follows the next message's run without a reload.
  await expect(working(page)).toHaveCount(0);
  await say(page, script({ usage: { tokens: input(800), costUsd: 0.75, context: { tokens: 2500, window: 10_000 } } }, { reply: "Two." }));
  await expect(reply(page, "Two.")).toBeVisible();
  await expect(total("Tokens")).toHaveText("2.0k");
  await expect(total("Cost")).toHaveText("$1.25");
  await expect(panel.getByText("2.5k / 10.0k · 25%"), "the context isn't added up").toBeVisible();

  await expect(working(page)).toHaveCount(0);
  const prompt = script({ usage: { tokens: input(3000), costUsd: 2 } }, { reply: "Read." });
  await say(
    page,
    script({ tool: "spawn_subagents", input: { subagents: [{ agent: "Reader", title: "Read", prompt }] } })
  );
  await expect(total("Tokens")).toHaveText("5.0k");
  await expect(total("Cost")).toHaveText("$3.25");
  // The report woke the manager.
  await expect(reply(page, "Scripted agent: no script found in the prompt.")).toBeVisible();
  await expect(working(page)).toHaveCount(0);

  await page.reload();
  await expect(total("Tokens")).toHaveText("5.0k");
  await expect(panel.getByRole("row", { name: "Manager" })).toContainText("2.0k$1.25");
  await expect(panel.getByRole("row", { name: "Subagents" })).toContainText("3.0k$2.00");
  await panel.getByRole("button", { name: "Breakdown" }).click();
  const dialog = page.getByRole("dialog", { name: "Usage breakdown" });
  await expect(dialog.getByRole("row", { name: /^Manager \(4\)/ })).toBeVisible();
  await expect(dialog.getByRole("row", { name: /^Total/ })).toContainText("5.0k$3.25");
});

test("a running subagent is stopped", async ({ ada, team }) => {
  const { page, api } = ada;
  await api.agent(team.slug, "Reader", "worker");
  await page.goto("/sessions");
  await say(
    page,
    script({
      tool: "spawn_subagents",
      input: { subagents: [{ agent: "Reader", title: "Sleep", prompt: script({ sleep: 60_000 }) }] },
    })
  );
  const panel = page.getByRole("complementary", { name: "Session details" });
  await expect(panel).toContainText("Waiting for subagents");
  await panel.getByRole("button", { name: "Stop all" }).click();
  await expect(panel).toContainText("1/1");
  await expect(panel).not.toContainText("Waiting for subagents");
});

test("pin, archive, restore and delete", async ({ ada }) => {
  const { page } = ada;
  await page.goto("/sessions");
  for (const title of ["Alpha", "Beta", "Gamma"]) {
    await sidebar(page).getByRole("link", { name: "New session" }).click();
    // Until it is shown, the composer on the page is still the last chat's.
    await expect(page.getByText("How can I help you today?")).toBeVisible();
    await say(page, script({ title }, { reply: `This is ${title}.` }));
    await expect(reply(page, `This is ${title}.`)).toBeVisible();
    await expect(sidebar(page).getByRole("link", { name: title })).toBeVisible();
  }
  const menu = async (title: string, item: string) => {
    await sidebar(page).getByRole("link", { name: title }).hover();
    await page.getByRole("button", { name: `Options for session "${title}"` }).click();
    await page.getByRole("menuitem", { name: item }).click();
  };
  await menu("Alpha", "Pin to top");
  await expect(sidebar(page).getByText("Pinned", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Pin session to top" }).click();
  await expect(page.getByRole("button", { name: "Unpin session" })).toBeVisible();

  await menu("Gamma", "Archive");
  await expect(sidebar(page).getByText("Session archived.")).toBeVisible();
  await expect(page).toHaveURL(/\/sessions$/);
  await sidebar(page).getByRole("link", { name: "View archived" }).click();
  await page.getByRole("link", { name: "Gamma" }).click();
  await expect(page.getByText("This session is archived and hidden from the sidebar.")).toBeVisible();
  await page.getByRole("button", { name: "Restore" }).click();
  await expect(sidebar(page).getByRole("link", { name: "Gamma" })).toBeVisible();

  await menu("Beta", "Delete permanently");
  await page.getByRole("button", { name: "Delete permanently" }).click();
  await expect(sidebar(page).getByText("Session deleted permanently.")).toBeVisible();

  await sidebar(page).getByRole("link", { name: "View all" }).click();
  await expect(page.getByText("2 total")).toBeVisible();
  await page.getByLabel("Select all").check();
  await page.getByRole("button", { name: "Archive selected" }).click();
  await expect(page.getByText("2 sessions archived.")).toBeVisible();
  await expect(page.getByText("No sessions yet", { exact: true })).toBeVisible();

  await page.goto("/settings/archived-sessions");
  await page.getByRole("listitem").filter({ hasText: "Alpha" }).getByRole("button", { name: "Delete" }).click();
  await page.getByRole("button", { name: "Delete permanently" }).click();
  await expect(page.getByRole("link", { name: "Alpha" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Gamma" })).toBeVisible();
});

test("a session of someone else, or none, isn't found", async ({ ada, team, person, allowed }) => {
  const { page } = ada;
  await page.goto("/sessions");
  await say(page, script({ reply: "Private." }));
  await expect(reply(page, "Private.")).toBeVisible();
  const grace = await person("Grace Hopper");
  await ada.api.addMember(team, grace);
  allowed.push(/^GET \/api\/sessions\/[0-9a-f-]+(\/events[^ ]*)? 404$/);
  await grace.page.goto(pathOf(page));
  await expect(grace.page.getByText("Session not found")).toBeVisible();
});

// People have no search box for sessions, as in ApexAgent: their agents search.
test("an agent finds an earlier session by its words", async ({ ada: { page } }) => {
  await page.goto("/sessions");
  await say(page, script({ title: "Holiday photos" }, { reply: "The zeppelin flew." }));
  await expect(reply(page, "The zeppelin flew.")).toBeVisible();
  await expect(sidebar(page).getByRole("link", { name: "Holiday photos" })).toBeVisible();
  await page.goto("/sessions");
  await say(page, script({ title: "Second" }, { tool: "search_sessions", input: { query: "zeppelin" } }, { reply: "Found it." }));
  await expect(reply(page, "Found it.")).toBeVisible();
  await page.getByRole("button", { name: /search_sessions/ }).click();
  await expect(page.getByRole("log").getByText(/Holiday photos/).first()).toBeVisible();
});
