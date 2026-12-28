import type { Page } from "@playwright/test";

import { expect, ids, openWorkspace, pathOf, setCookies, test } from "./app.ts";
import { fixtures } from "./mock/api.ts";

test("moving between pages keeps the layout and what was typed", async ({ page }) => {
  const reads: string[] = [];
  page.on("request", (request) => reads.push(new URL(request.url()).pathname));
  await page.goto("/sessions");
  const composer = page.getByPlaceholder("Message ApexBuild...").filter({ visible: true });
  await composer.fill("A half-written message");
  await page.evaluate(() => {
    (document.querySelector("aside") as HTMLElement & { mark?: boolean }).mark = true;
  });

  await page.getByRole("link", { name: "Overview", exact: true }).click();
  await expect(page.getByText("Workspace activity")).toBeVisible();
  await expect(composer).toHaveCount(0);
  await page.getByRole("link", { name: "Knowledge", exact: true }).click();
  await expect(page.getByText("Manager / worker knowledge")).toBeVisible();
  // Into a workspace, around in it, and back.
  await openWorkspace(page, "Acme");
  await expect(page.getByText("Add dark mode to invoices")).toBeVisible();
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await expect(page.getByText("Reviewer").filter({ visible: true }).first()).toBeVisible();
  await page.goBack();
  await expect(page.getByText("Add dark mode to invoices")).toBeVisible();
  await page.getByRole("link", { name: "Account home" }).click();
  await page.getByRole("link", { name: "New session", exact: true }).click();
  await expect(composer).toHaveValue("A half-written message");

  expect(
    await page.evaluate(
      () => (document.querySelector("aside") as HTMLElement & { mark?: boolean }).mark
    )
  ).toBe(true);
  // The layouts read their data once.
  expect(reads.filter((path) => path === "/api/workspaces/acme/access")).toHaveLength(1);
  expect(reads.filter((path) => path === "/api/auth/me")).toHaveLength(1);
});

test("switching sessions resets the conversation", async ({ page }) => {
  await page.goto(`/sessions/${ids.chat}`);
  await expect(page.getByText(/The retry logic is in place/)).toBeVisible();
  await page.getByRole("link", { name: /Audit the invoice exports/ }).click();
  await expect(page.getByText(/asked two people/).filter({ visible: true })).toBeVisible();
  await expect(page.getByText(/The retry logic is in place/)).toBeHidden();
  expect(pathOf(page)).toBe(`/sessions/${ids.subagents}`);
});

test("a link opened in a new tab stays the browser's", async ({ page, context }) => {
  await page.goto("/acme/tasks");
  const opened = context.waitForEvent("page");
  await page.getByRole("link", { name: "Agents", exact: true }).click({ modifiers: ["ControlOrMeta"] });
  await opened;
  expect(pathOf(page)).toBe("/acme/tasks");
});

test("Markdown renders code, math and diagrams from the app's own files", async ({ page }) => {
  await page.goto(`/sessions/${ids.chat}`);
  // Drawn when the browser is idle, which takes seconds with many tests at once.
  await expect(page.locator('[data-streamdown="mermaid"] svg').first()).toBeVisible({
    timeout: 20_000,
  });
  // The formula shows once: KaTeX's copy for screen readers is clipped to a pixel.
  const formula = page.locator(".katex");
  await expect(formula).toHaveCount(1);
  await expect(formula.locator(".katex-html")).toBeVisible();
  await expect(formula.locator(".katex-mathml")).toHaveCSS("width", "1px");
  await expect(formula.locator(".katex-mathml")).toHaveCSS("overflow", "hidden");
  await expect
    .poll(() =>
      page.evaluate(() =>
        [...document.fonts].some((f) => f.family.includes("KaTeX_Main") && f.status === "loaded")
      )
    )
    .toBe(true);
  // Highlighted: more than one colour in the code.
  const code = page.locator('[data-streamdown="code-block"]').filter({ hasText: "backoff" });
  await expect
    .poll(() =>
      code.locator("span").evaluateAll((spans) => new Set(spans.map((s) => getComputedStyle(s).color)).size)
    )
    .toBeGreaterThan(2);
  expect(await page.evaluate(() => document.fonts.check('14px "Geist"'))).toBe(true);
});

test("the session panel ends with the repositories", async ({ page }) => {
  await page.goto(`/sessions/${ids.chat}`);
  const panel = page.getByRole("complementary", { name: "Session details" });
  await expect(panel.getByText("payments", { exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: /Manager agent|Repositories/i })).toHaveCount(2);
  await expect(panel).not.toContainText(/deploy|build|public link/i);
});

test("signing out leaves nothing of the account behind", async ({ page, allowed }) => {
  allowed.push(/401/);
  await page.goto("/acme/tasks");
  await expect(page.getByText("Add dark mode to invoices")).toBeVisible();
  await page.getByRole("button", { name: /account menu/ }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await expect(page.getByText("Add dark mode to invoices")).toHaveCount(0);
});

test("a session that ended elsewhere goes to sign in", async ({ page, context, allowed }) => {
  allowed.push(/401/);
  await page.goto("/acme/tasks");
  await expect(page.getByText("Add dark mode to invoices")).toBeVisible();
  await setCookies(context, { mock: "out" });
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
});

test.describe("the desktop app", () => {
  test.beforeEach(({ context }) => setCookies(context, { "mock-mode": "local" }));

  test("has no signing out, password or registration", async ({ page }) => {
    await page.goto("/settings/account");
    await expect(page.getByText("ada@example.com")).toBeVisible();
    await expect(page.locator("body")).not.toContainText(/password|sign out|connected accounts/i);
    for (const path of ["/", "/acme/tasks"]) {
      await page.goto(path);
      await page.getByRole("button", { name: /account menu/ }).click();
      await expect(page.getByRole("menuitem", { name: "Account settings" })).toBeVisible();
      await expect(page.getByRole("menuitem", { name: "Sign out" })).toHaveCount(0);
    }
    await page.getByRole("menuitem", { name: "Server settings" }).click();
    await expect.poll(() => pathOf(page)).toBe("/settings/github-app");
    await expect(page.getByRole("link", { name: "Registration" })).toHaveCount(0);
    await page.goto("/settings/registration");
    await expect.poll(() => pathOf(page)).toBe("/settings/github-app");
    await page.goto("/onboarding");
    await expect(page.getByText("Welcome to ApexBuild")).toBeVisible();
    await expect(page.getByText("Sign out")).toHaveCount(0);
  });
});

test.describe("full access to the computer", () => {
  const listPath = "/api/workspaces/acme/agents";
  const agentPath = `${listPath}/${ids.agent}`;
  const { agents } = fixtures[listPath] as { agents: { id: string; name: string }[] };
  const name = agents.find((agent) => agent.id === ids.agent)!.name;
  const label = "Full access to this computer";

  /** Answers as a server whose agent `ids.agent` has it. */
  const withFullAccess = async (page: Page) => {
    await page.route(`**${listPath}`, (route) =>
      route.fulfill({ json: { agents: agents.map((agent) => ({ ...agent, fullAccess: agent.id === ids.agent })) } })
    );
    await page.route(`**${agentPath}`, (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ json: { agent: { ...agents.find((agent) => agent.id === ids.agent), fullAccess: true } } })
        : route.fulfill({ json: {} })
    );
  };
  const savedBody = (page: Page, method: string) =>
    page
      .waitForRequest((request) => request.method() === method && request.url().includes(listPath))
      .then((request) => request.postDataJSON() as { fullAccess?: boolean });

  test("the desktop app's switch says what it means and is saved", async ({ page, context }) => {
    await setCookies(context, { "mock-mode": "local" });
    await page.goto(`/acme/agents/${ids.agent}`);
    await expect(page.getByRole("heading", { name: "Execution" })).toBeVisible();
    const box = page.getByRole("checkbox", { name: label });
    await expect(box).not.toBeChecked();
    await expect(page.getByText(/works only in its own working folder/)).toBeVisible();
    await expect(page.getByText(/the director, and ApexBuild when it fixes merge conflicts/)).toBeVisible();
    await box.check();
    await expect(page.getByText(/can read, change and delete anything you can/)).toBeVisible();
    await expect(page.getByText(/other agents that may delegate to this one, the director, workflows/)).toBeVisible();
    await expect(page.getByText(/ApexBuild when it fixes merge conflicts by itself.*your oldest worker/)).toBeVisible();
    const saved = savedBody(page, "PATCH");
    await page.getByRole("button", { name: "Save changes" }).click();
    expect((await saved).fullAccess).toBe(true);
  });

  test("a new agent starts without it, and one that has it can lose it", async ({ page, context }) => {
    await setCookies(context, { "mock-mode": "local" });
    await withFullAccess(page);
    await page.goto(`/acme/agents/${ids.agent}`);
    const box = page.getByRole("checkbox", { name: label });
    await expect(box).toBeChecked();
    await box.uncheck();
    const saved = savedBody(page, "PATCH");
    await page.getByRole("button", { name: "Save changes" }).click();
    expect((await saved).fullAccess).toBe(false);
    await page.goto("/acme/agents/new");
    await expect(page.getByRole("checkbox", { name: label })).not.toBeChecked();
  });

  test("only the card of an agent that has it shows the badge", async ({ page, context }) => {
    await setCookies(context, { "mock-mode": "local" });
    await withFullAccess(page);
    await page.goto("/acme/agents");
    await expect(page.getByRole("link", { name })).toContainText("Full access");
    await expect(page.getByText("Full access", { exact: true })).toHaveCount(1);
  });

  test("a server shows and sends none of it", async ({ page }) => {
    await withFullAccess(page);
    await page.goto("/acme/agents");
    await expect(page.getByRole("link", { name })).toBeVisible();
    await expect(page.getByText("Full access", { exact: true })).toHaveCount(0);
    await page.goto(`/acme/agents/${ids.agent}`);
    await expect(page.getByRole("heading", { name: "Runtimes" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Execution" })).toHaveCount(0);
    await expect(page.getByText(label)).toHaveCount(0);
    const saved = savedBody(page, "PATCH");
    await page.getByRole("button", { name: "Save changes" }).click();
    expect("fullAccess" in (await saved)).toBe(false);
  });
});

/**
 * Event streams the test speaks for (`emit`), and animation frames that wait
 * for `releaseFrames` when an event asked for them: a page can then be left
 * between an event and the frame that shows it.
 */
async function controlEvents(page: Page) {
  await page.addInitScript(() => {
    const sources = new Set<{ url: string; onmessage?: (event: { data: string }) => void }>();
    let holding = false;
    let held: (() => void)[] = [];
    const cancelled = new Set<number>();
    const request = window.requestAnimationFrame.bind(window);
    const cancel = window.cancelAnimationFrame.bind(window);
    let nextId = 1_000_000_000;
    window.requestAnimationFrame = (callback) => {
      if (!holding) return request(callback);
      const id = nextId++;
      held.push(() => void (cancelled.has(id) || callback(performance.now())));
      return id;
    };
    window.cancelAnimationFrame = (id) => {
      cancelled.add(id);
      cancel(id);
    };
    Object.assign(window, {
      EventSource: class {
        static CLOSED = 2;
        readyState = 1;
        onmessage?: (event: { data: string }) => void;
        constructor(readonly url: string) {
          sources.add(this);
        }
        addEventListener() {}
        close() {
          sources.delete(this);
        }
      },
      streams: (path: string) => [...sources].filter((source) => source.url.includes(path)).length,
      emit: (path: string, event: object, hold: boolean) => {
        holding = hold;
        for (const source of sources) {
          if (source.url.includes(path)) source.onmessage?.({ data: JSON.stringify(event) });
        }
        holding = false;
      },
      releaseFrames: () => {
        for (const run of held) run();
        held = [];
      },
    });
  });
  type Controls = {
    streams(path: string): number;
    emit(path: string, event: object, hold: boolean): void;
    releaseFrames(): void;
  };
  return {
    following: (path: string) =>
      page.waitForFunction((path) => (window as unknown as Controls).streams(path) === 1, path),
    emit: (path: string, event: object) =>
      page.evaluate(([path, event]) => (window as unknown as Controls).emit(path, event, false), [path, event] as const),
    /** A message of the agent arrives; with `hold`, its frame doesn't come yet. */
    message: (path: string, seq: number, text: string, hold = false) =>
      page.evaluate(
        ([path, event, hold]) => (window as unknown as Controls).emit(path, event, hold),
        [
          path,
          {
            type: "message-added",
            seq,
            at: new Date().toISOString(),
            message: { id: `live-${seq}`, role: "assistant", versions: [text] },
          },
          hold,
        ] as const
      ),
    releaseFrames: () => page.evaluate(() => (window as unknown as Controls).releaseFrames()),
  };
}

for (const { name, start, path, away } of [
  { name: "chat", start: `/sessions/${ids.chat}`, path: `/sessions/${ids.chat}/events`, away: "Knowledge" },
  { name: "director's chat", start: `/sessions/${ids.director}`, path: `/sessions/${ids.director}/events`, away: "Overview" },
]) {
  test(`a ${name} left while an event waits for its frame goes on when it is shown again`, async ({ page }) => {
    const events = await controlEvents(page);
    const cursor = (fixtures[`/api${start}`] as {
      session: { cursor: number };
    }).session.cursor;
    await page.goto(start);
    await events.following(path);
    await events.message(path, cursor + 1, "Before leaving.");
    await expect(page.getByText("Before leaving.")).toBeVisible();

    await events.message(path, cursor + 2, "While leaving.", true);
    await page.getByRole("link", { name: away, exact: true }).first().click();
    await expect(page.getByText("Before leaving.")).toBeHidden();
    await events.releaseFrames();
    await page.goBack();
    await events.following(path);
    // The snapshot is loaded again, and then the stream goes on after it.
    await events.message(path, cursor + 1, "After coming back.");
    await expect(page.getByText("After coming back.")).toBeVisible();
  });
}

test("a thought stays collapsed, also while it streams, until it is clicked", async ({ page }) => {
  const events = await controlEvents(page);
  const path = `/sessions/${ids.chat}/events`;
  await page.goto(`/sessions/${ids.chat}`);
  await events.following(path);
  let seq = 1000;
  const emit = (event: object) => events.emit(path, { seq: ++seq, at: new Date().toISOString(), messageId: "live", ...event });
  await emit({ type: "message-added", message: { id: "live", role: "assistant", versions: [""], blocks: [], streaming: true } });
  const thoughts = page.locator(".is-assistant").last().getByRole("button", { name: /^(Thinking|Thought for)/ });

  await emit({ type: "reasoning-delta", delta: "First idea." });
  await expect(thoughts).toHaveText("Thinking...");
  await expect(thoughts).toHaveAttribute("aria-expanded", "false");
  await emit({ type: "reasoning-delta", delta: " And more of it." });
  await expect(page.getByText("First idea.")).toHaveCount(0);

  await thoughts.click();
  await expect(page.getByText("First idea. And more of it.")).toBeVisible();
  await emit({ type: "reasoning-end", duration: 3 });
  await expect(thoughts).toHaveText("Thought for 3 seconds");
  // The next one starts collapsed, and the opened one stays open.
  await emit({ type: "text-delta", delta: "An answer." });
  await emit({ type: "reasoning-delta", delta: "Second idea." });
  await expect(thoughts).toHaveCount(2);
  await expect(thoughts.last()).toHaveAttribute("aria-expanded", "false");
  await page.waitForTimeout(1500);
  await expect(page.getByText("First idea. And more of it.")).toBeVisible();
  await expect(page.getByText("Second idea.")).toHaveCount(0);

  await thoughts.first().click();
  await expect(page.getByText("First idea.")).toHaveCount(0);
});

/** The recorded task has no manager yet: give it one, in the chat's session. */
async function withManager(page: Page) {
  const detail = fixtures[`/api/tasks/${ids.task}`] as { task: { assigneeId: string } };
  const session = { id: ids.chat, agentId: null, userId: detail.task.assigneeId, state: "completed", activeRunId: null, updatedAt: new Date().toISOString() };
  await page.route(`**/api/tasks/${ids.task}`, (route) =>
    route.fulfill({ json: { ...detail, session } })
  );
}

// The answer to a sent message and the run's events come on two connections:
// a short run can be over before the answer is there.
for (const { name, start, path, placeholder } of [
  { name: "chat", start: `/sessions/${ids.chat}`, path: `/sessions/${ids.chat}`, placeholder: "Message ApexBuild..." },
  { name: "director's chat", start: `/sessions/${ids.director}`, path: `/sessions/${ids.director}`, placeholder: "Ask your director…" },
  { name: "task's chat", start: `/tasks/${ids.task}`, path: `/sessions/${ids.chat}`, placeholder: "Message " },
]) {
  test(`a run that ends before its request is answered doesn't keep a ${name} working`, async ({ page }) => {
    const events = await controlEvents(page);
    if (start.includes("/tasks/")) await withManager(page);
    const run = { id: "run-1", status: "queued", trigger: "user", agentId: null };
    let answer = () => {};
    const answered = new Promise<void>((resolve) => (answer = resolve));
    await page.route(`**${path}/runs`, async (route) => {
      await answered;
      await route.fulfill({ status: 202, json: { run } });
    });
    await page.goto(start);
    if (start.includes("/tasks/")) await page.getByRole("tab", { name: "Agent" }).click();
    await events.following(`${path}/events`);
    const composer = page.getByPlaceholder(placeholder).filter({ visible: true });
    await composer.fill("Quick question");
    const sent = page.waitForRequest(`**${path}/runs`);
    await composer.press("Enter");
    await sent;

    const at = new Date().toISOString();
    await events.emit(`${path}/events`, { type: "run-updated", seq: 1001, at, run });
    await events.message(`${path}/events`, 1002, "Quick answer.");
    await events.emit(`${path}/events`, { type: "run-updated", seq: 1003, at, run: { ...run, status: "completed" } });
    await expect(page.getByText("Quick answer.")).toBeVisible();
    const response = page.waitForResponse(`**${path}/runs`);
    answer();
    await (await response).finished();
    await composer.fill("Another one");
    await expect(page.getByRole("button", { name: /^(Submit|Send)/ }).filter({ visible: true })).toBeEnabled();
    await expect(page.getByRole("button", { name: /^Stop/ })).toHaveCount(0);
  });
}

for (const { name, start, path } of [
  { name: "chat", start: `/sessions/${ids.chat}`, path: `/sessions/${ids.chat}` },
  { name: "task's chat", start: `/tasks/${ids.task}`, path: `/sessions/${ids.chat}` },
]) {
  test(`a ${name} stops saying that a reply failed once a later one succeeded`, async ({ page }) => {
    const events = await controlEvents(page);
    if (start.includes("/tasks/")) await withManager(page);
    await page.goto(start);
    if (start.includes("/tasks/")) await page.getByRole("tab", { name: "Agent" }).click();
    await events.following(`${path}/events`);
    const at = new Date().toISOString();
    const ends = (seq: number, id: string, end: object) =>
      events.emit(`${path}/events`, {
        type: "run-updated",
        seq,
        at,
        run: { id, trigger: "user", agentId: null, ...end },
      });
    const failure = page.getByText("The model is overloaded.").filter({ visible: true });
    await ends(1001, "run-1", { status: "failed", error: "The model is overloaded." });
    await expect(failure).toBeVisible();
    // Another tab's message, or one that waited in the queue: this page sent nothing.
    await ends(1002, "run-2", { status: "completed" });
    await expect(failure).toHaveCount(0);
  });
}

test("a model list doesn't change under the mouse when a model check ends", async ({ page }) => {
  const codex = (models: object[]) => ({
    runtimes: [{ id: "codex-sdk", name: "Codex SDK", description: "", models }],
  });
  const models = ["One", "Two", "Three"].map((name) => ({ id: name.toLowerCase(), name, provider: "openai" }));
  let checked = false;
  await page.route("**/api/runtimes", (route) => route.fulfill({ json: codex(checked ? [] : models) }));
  await page.route("**/runtimes/discovery", (route) =>
    route.fulfill({
      json: { discovery: { id: "discovery-1", status: checked ? "completed" : "running", trigger: "auto", createdAt: new Date().toISOString() } },
    })
  );
  await page.goto("/acme/agents/new");
  await page.getByLabel("Primary model").click();
  await expect(page.getByRole("option", { name: "Two" })).toBeVisible();

  // The workers turn out to have no credentials for this runtime.
  checked = true;
  await expect(page.getByText(/Checking which models/)).toHaveCount(0);
  await expect(page.getByText(/no longer offers/)).toBeVisible();
  await expect(page.getByRole("option")).toHaveCount(3);
  await page.getByRole("option", { name: "Two" }).click();
  // Closed, it follows the catalog again, and the row says what is wrong with the choice.
  await expect(page.getByText('Codex SDK no longer offers "two". Pick another model.')).toBeVisible();
  await expect(page.getByLabel("Primary model")).toBeDisabled();
});
