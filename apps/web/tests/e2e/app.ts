// What the end-to-end tests share: a server, people in browsers of their own,
// and a watch over everything those browsers must never do.
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";

import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Page,
  type TestInfo,
  test as base,
} from "@playwright/test";

import type { RunStats } from "@apex/protocol/sessions";

import { type Mode, type RunningServer, startServer } from "./server.ts";

export { expect };

export const PASSWORD = "correct-horse-battery";

/** A step of the scripted runtime (`packages/runner/src/scripted.ts`). */
export type Step =
  | { title: string }
  | { reply: string }
  | { thinking: string }
  | { sleep: number }
  | { waitForFile: string }
  | { waitForMessage: true }
  | { shell: string }
  | { environment: true }
  | { usage: RunStats }
  | { error: string }
  | { errorUnlessRetry: string }
  | { resume: true }
  | { tool: string; input?: Record<string, unknown> };

/** A prompt the scripted runtime plays. */
export const script = (...steps: Step[]) => JSON.stringify(steps);

/** Holds a run at its `step` until `open()`: for what must happen while it works. */
export function gate(server: RunningServer): { step: Step; open: () => Promise<void> } {
  const file = path.join(server.dataDir, `gate-${randomUUID()}`);
  return { step: { waitForFile: file }, open: () => writeFile(file, "") };
}

/** Someone at a browser of their own. */
export type Person = {
  name: string;
  email: string;
  page: Page;
  context: BrowserContext;
  /** The API with this person's cookies, to set up what a test isn't about. */
  api: Api;
};

export type Agent = { id: string; name: string };

export type Team = { id: string; slug: string; name: string; organizationId: string };

/** JSON requests that throw on an error answer. */
export class Api {
  readonly #request: APIRequestContext;
  readonly #url: string;

  constructor(request: APIRequestContext, url: string) {
    this.#request = request;
    this.#url = url;
  }

  async send<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.#request.fetch(`${this.#url}${path}`, {
      method,
      // What a browser sends for the app's own requests; the server checks it.
      headers: { Origin: this.#url, "Content-Type": "application/json" },
      ...(body !== undefined && { data: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok()) throw new Error(`${method} ${path}: HTTP ${response.status()} ${text}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  get = <T>(path: string) => this.send<T>("GET", path);
  post = <T>(path: string, body: unknown = {}) => this.send<T>("POST", path, body);
  patch = <T>(path: string, body: unknown) => this.send<T>("PATCH", path, body);

  /** A workspace of the test's own, so tests can share a server. */
  async workspace(name = `Team ${randomUUID().slice(0, 6)}`): Promise<Team> {
    const { workspace } = await this.post<{ workspace: Team }>(
      "/api/workspaces",
      { name }
    );
    return workspace;
  }

  /** Put someone in the workspace's organization, and so in the workspace. */
  async addMember(team: Team, person: Person, role: "admin" | "member" = "member"): Promise<void> {
    const { user } = await person.api.get<{ user: { id: string } }>("/api/auth/me");
    await this.post(`/api/organizations/${team.organizationId}/members`, { userId: user.id, role });
  }

  /** An agent on the scripted runtime. */
  async agent(
    workspace: string,
    name: string,
    role: "manager" | "worker" = "manager",
    extra: Record<string, unknown> = {}
  ): Promise<Agent> {
    const { agent } = await this.post<{ agent: Agent }>(`/api/workspaces/${workspace}/agents`, {
      name,
      role,
      description: role === "worker" ? "Does the work it is given." : "",
      instructions: "",
      runtimes: [{ runtime: "scripted", model: "scripted" }],
      isDefault: role === "manager",
      ...extra,
    });
    return agent;
  }
}

/**
 * Collects what no page may do: log an error, throw, get an error answer or
 * ask another host for something. A test names what it expects in `allowed`,
 * matched against `GET /api/… 404` or the logged text.
 */
class Watch {
  readonly problems: string[] = [];
  readonly allowed: RegExp[] = [];

  constructor(private readonly origin: string) {}

  #report(problem: string) {
    if (!this.allowed.some((pattern) => pattern.test(problem))) this.problems.push(problem);
  }

  add(context: BrowserContext) {
    context.on("weberror", (event) => this.#report(`uncaught: ${event.error().stack ?? event.error().message}`));
    context.on("console", (message) => {
      // Failed requests are judged by their answer, below.
      if (message.type() !== "error" || message.text().startsWith("Failed to load resource")) return;
      this.#report(`console: ${message.text()} (${message.location().url})`);
    });
    context.on("request", (request) => {
      const url = new URL(request.url());
      if (/^(https?|wss?):$/.test(url.protocol) && url.origin !== this.origin) this.#report(`other host: ${url.href}`);
    });
    context.on("response", (response) => {
      if (response.status() < 400) return;
      const url = new URL(response.url());
      this.#report(`${response.request().method()} ${url.pathname}${url.search} ${response.status()}`);
    });
  }
}

type Fixtures = {
  /** Which server a test file uses: the shared one, or one of its own. */
  mode: Mode;
  /** Expected error answers and logs of this test; add to it before they happen. */
  allowed: RegExp[];
  watch: Watch;
  /** A server only this test uses, on an empty data directory. */
  emptyServer: RunningServer;
  /** A new account, signed in, in a browser of its own. */
  person: (name: string) => Promise<Person>;
  /** The test's first person. */
  ada: Person;
  /** Ada's workspace. */
  team: Team;
};

type WorkerFixtures = { server: RunningServer; admin: APIRequestContext };

async function attachOutput(server: RunningServer, info: TestInfo) {
  if (info.status !== info.expectedStatus) {
    await info.attach("server output", { body: server.output(), contentType: "text/plain" });
  }
}

export async function openBrowser(browser: Browser, server: RunningServer, watch: Watch): Promise<BrowserContext> {
  const context = await browser.newContext({ baseURL: server.url });
  watch.add(context);
  return context;
}

export const test = base.extend<Fixtures, WorkerFixtures>({
  server: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const server = await startServer();
      await use(server);
      await server.stop();
    },
    { scope: "worker", timeout: 60_000 },
  ],

  /** The server's first account, its admin, who keeps registration open for the tests' people. */
  admin: [
    async ({ server, playwright }, use) => {
      const request = await playwright.request.newContext();
      const api = new Api(request, server.url);
      await api.post("/api/auth/register", { name: "Admin", email: "admin@example.com", password: PASSWORD });
      await api.patch("/api/registration", { registrationOpen: true });
      // Agents as processes, without Docker. Containers have tests of their own (`containers.spec.ts`).
      await api.patch("/api/workers/local/settings", { runtime: "local" });
      await use(request);
      await request.dispose();
    },
    { scope: "worker", timeout: 60_000 },
  ],

  mode: ["server", { option: true }],

  emptyServer: async ({ mode }, use, info) => {
    const server = await startServer({ mode });
    await use(server);
    await attachOutput(server, info);
    await server.stop();
  },

  watch: async ({ server }, use) => {
    const watch = new Watch(server.url);
    await use(watch);
    expect(watch.problems).toEqual([]);
  },

  allowed: async ({ watch }, use) => use(watch.allowed),

  person: async ({ server, admin: _admin, browser, watch }, use, info) => {
    const contexts: BrowserContext[] = [];
    await use(async (name) => {
      const context = await openBrowser(browser, server, watch);
      contexts.push(context);
      const email = `${name.toLowerCase().replace(/\W+/g, ".")}-${randomUUID().slice(0, 8)}@example.com`;
      const api = new Api(context.request, server.url);
      await api.post("/api/auth/register", { name, email, password: PASSWORD });
      return { name, email, page: await context.newPage(), context, api };
    });
    await attachOutput(server, info);
    await Promise.all(contexts.map((context) => context.close()));
  },

  ada: async ({ person }, use) => use(await person("Ada Lovelace")),
  team: async ({ ada }, use) => use(await ada.api.workspace()),
});

export { Watch };

export const pathOf = (page: Page) => new URL(page.url()).pathname;

/** The workspace select of the shown composer, with `name` chosen. */
export const chosenWorkspace = (page: Page, name: string) =>
  page.locator("form").filter({ visible: true }).getByRole("button", { name });

/** Choose another workspace, or "Director", for a new session. */
export async function chooseWorkspace(page: Page, from: string, to: string) {
  await chosenWorkspace(page, from).click();
  await page.getByRole("option", { name: to }).click();
}

/**
 * The chat's composer. Pages you left stay in the document, hidden (`router/keep-alive.tsx`): look at the shown one.
 */
export const composer = (page: Page) => page.getByPlaceholder("Message ApexBuild...").filter({ visible: true });

/** Write a message and send it, as the Enter key does. */
export async function say(page: Page, text: string) {
  // Right after a navigation the composer found may be the page's before, just
  // being hidden: look for it again.
  await expect(() => composer(page).fill(text, { timeout: 1_000 })).toPass();
  await composer(page).press("Enter");
}
