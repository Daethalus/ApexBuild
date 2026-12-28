import { type BrowserContext, expect, type Page, test as base } from "@playwright/test";

import { fixtures } from "./mock/api.ts";

/**
 * Fails a test on anything a page must never do: log an error, throw, or ask
 * another host for something. Failed API answers a test expects are listed in
 * `allowed`; the browser logs each as an error.
 */
export const test = base.extend<{ allowed: RegExp[]; watch: void }>({
  // eslint-disable-next-line no-empty-pattern
  allowed: async ({}, use) => use([]),
  watch: [
    async ({ page, allowed, baseURL }, use) => {
      const problems: string[] = [];
      page.on("pageerror", (error) => problems.push(`uncaught: ${error.message}`));
      page.on("console", (message) => {
        if (message.type() !== "error") return;
        const text = `${message.text()} ${message.location().url}`;
        if (!allowed.some((pattern) => pattern.test(text))) problems.push(`console: ${text}`);
      });
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (/^(https?|wss?):$/.test(url.protocol) && url.origin !== baseURL) {
          problems.push(`other host: ${url.href}`);
        }
      });
      await use();
      expect(problems).toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };

export const setCookies = (context: BrowserContext, cookies: Record<string, string>) =>
  context.addCookies(
    Object.entries(cookies).map(([name, value]) => ({ name, value, url: "http://localhost:4173" }))
  );

/** The menu at the top of the sidebar: Account home and the workspaces. */
export const placeButton = (page: Page) =>
  page.getByRole("button", { name: /switch workspace$/ }).filter({ visible: true });

/** Open a workspace from it. */
export async function openWorkspace(page: Page, name: string) {
  await placeButton(page).click();
  await page.getByRole("menuitem", { name: new RegExp(`^${name}`) }).click();
}

export const pathOf = (page: Page) => new URL(page.url()).pathname;

/** The id at the end of the fixture whose answer matches. */
function idOf(prefix: string, matches: (body: never) => boolean): string {
  for (const [path, body] of Object.entries(fixtures)) {
    const id = path.startsWith(prefix) ? path.slice(prefix.length) : "";
    if (/^[\w-]{36,}$/.test(id) && matches(body as never)) return id;
  }
  throw new Error(`No fixture under ${prefix}`);
}

type Session = { session: { title: string } };
const session = (title: string) =>
  idOf("/api/sessions/", (body: Session) => body.session.title.startsWith(title));

const workflow = idOf("/api/workspaces/acme/workflows/", () => true);

export const ids = {
  organization: "0c5f9a52-6f5e-4a0e-9a5e-3c1b8f1f7a10",
  chat: session("Retry"),
  subagents: session("Audit"),
  failed: session("Plan"),
  archived: session("Old"),
  director: session("What is Acme"),
  /** In the workspace Research lab; the others are Acme's. */
  lab: session("Summarize"),
  task: idOf("/api/tasks/", () => true),
  agent: idOf("/api/workspaces/acme/agents/", () => true),
  workflow,
  run: idOf(`/api/workspaces/acme/workflows/${workflow}/runs/`, () => true),
};
