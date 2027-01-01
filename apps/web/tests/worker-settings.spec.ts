import type { Page } from "@playwright/test";

import type { WorkerSettings } from "@apex/protocol/worker-settings";
import type { WorkerInfo } from "@apex/protocol/workers";

import { expect, ids, pathOf, setCookies, test } from "./app.ts";
import { workerList } from "./mock/api.ts";

type Change = Omit<Partial<WorkerInfo>, "settings"> & { settings?: Partial<WorkerSettings> };

/** Answers with the workers as `change` makes the built-in one, which a test can change again. */
async function serve(page: Page, change: Change = {}, mode = "server") {
  const all = workerList(mode);
  const [first, ...others] = all.workers;
  const state = {
    worker: { ...first, ...change, settings: { ...first.settings!, ...change.settings } } as WorkerInfo,
    /** How often the list was read. */
    reads: 0,
    sent: [] as unknown[],
    /** What a save answers instead of the changed worker. */
    refuse: null as string | null,
  };
  await page.route("**/api/workers", (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    state.reads++;
    return route.fulfill({ json: { ...all, workers: [state.worker, ...others] } });
  });
  await page.route("**/api/workers/local/settings", (route) => {
    const patch = route.request().postDataJSON();
    state.sent.push(patch);
    if (state.refuse) return route.fulfill({ status: 400, json: { error: state.refuse } });
    const { settings } = state.worker;
    state.worker = {
      ...state.worker,
      settings: { ...settings!, ...patch, sessionData: { ...settings!.sessionData, ...patch.sessionData } },
      revision: state.worker.revision + 1,
    };
    return route.fulfill({ json: state.worker });
  });
  return state;
}

/** Waits until the page has read the list again. */
async function polled(state: { reads: number }) {
  const { reads } = state;
  await expect.poll(() => state.reads, { timeout: 10_000 }).toBeGreaterThan(reads + 1);
}

const save = (page: Page) => page.getByRole("button", { name: "Save changes" });
const capabilities = workerList().workers[0].capabilities!;
const gone = (reason: string) => ({ available: false, reason });

test("the list says what each worker does and opens its settings", async ({ page }) => {
  const state = await serve(page);
  await page.goto("/settings/workers");
  const row = page.getByRole("listitem").filter({ hasText: "Built-in worker" });
  await expect(row).toContainText("Online");
  await expect(row).toContainText("Containers · Docker 29.1");
  await expect(row).toContainText("1 / 4 runs");
  await expect(page.getByRole("listitem").filter({ hasText: "build-box" })).toContainText("never connected");

  const { settings } = state.worker;
  state.worker = {
    ...state.worker,
    settings: { ...settings!, sandbox: true },
    status: { revision: 4, state: "preparing", message: "Pulling the image, 40 %" },
  };
  await expect(row).toContainText("Preparing");
  await expect(row).toContainText("Sandboxes · Docker 29.1 · Pulling the image, 40 %");
  state.worker = {
    ...state.worker,
    settings: { ...settings!, gpu: true },
    status: { revision: 5, state: "problem", message: "Docker doesn't answer. Start it." },
  };
  await expect(row).toContainText("Containers · GPU · Docker 29.1 · Docker doesn't answer. Start it.");
  await expect(row).toContainText("Problem");
  state.worker = { ...state.worker, settings: { ...settings!, enabled: false } };
  await expect(row).toContainText("Turned off");

  await page.getByRole("link", { name: "Built-in worker" }).click();
  await expect.poll(() => pathOf(page)).toBe("/settings/workers/local");
  await expect(page.getByRole("heading", { name: "Built-in worker" })).toBeVisible();
  await page.getByRole("main").getByRole("link", { name: "Workers" }).last().click();
  await expect(row).toBeVisible();
});

test("a worker that reports none of it yet is still listed", async ({ page }) => {
  await page.route("**/api/workers", (route) => {
    const all = workerList();
    return route.fulfill({
      json: {
        ...all,
        workers: all.workers.map(({ settings: _s, capabilities: _c, status: _t, sessionData: _d, ...rest }) => rest),
      },
    });
  });
  await page.goto("/settings/workers");
  await expect(page.getByRole("listitem").filter({ hasText: "Built-in worker" })).toContainText("1 / 4 runs");
  await page.goto("/settings/workers/local");
  await expect(page.getByText("Its settings aren't known yet.")).toBeVisible();
  await page.goto("/settings/workers/nope");
  await expect(page.getByText("There is no such worker.")).toBeVisible();
});

test("a save sends only what changed, and the page follows the worker", async ({ page }) => {
  const state = await serve(page);
  await page.goto("/settings/workers/local");
  await expect(save(page)).toHaveCount(0);
  await page.getByLabel("Runs at once").fill("8");
  await page.getByLabel("Memory").fill("1.5");
  await page.getByLabel("Pack after").fill("");
  await page.getByLabel("At most").fill("50");
  await page.getByRole("checkbox", { name: "Sandbox" }).check();
  await save(page).click();
  await expect(page.getByText("Changes saved").last()).toBeVisible();
  expect(state.sent).toEqual([
    { slots: 8, sandbox: true, memoryMib: 1536, sessionData: { compactAfterHours: null, maxGb: 50 } },
  ]);
  await expect(page.getByText("The worker is getting the new settings. Runs in progress aren't cut off.")).toBeVisible();
  // However long it takes: also on a page opened meanwhile.
  await page.reload();
  await expect(page.getByText("The worker is getting the new settings.")).toBeVisible();
  state.worker = { ...state.worker, status: { revision: 4, state: "preparing", message: "Starting the sandbox…" } };
  await expect(page.getByText("Starting the sandbox…")).toBeVisible();
  state.worker = { ...state.worker, status: { revision: 4, state: "problem", message: "It can't open /dev/kvm." } };
  await expect(page.getByText("It can't open /dev/kvm.")).toBeVisible();
  await expect(page.getByText("It takes no new runs until this is solved.")).toBeVisible();
  state.worker = { ...state.worker, status: { revision: 4, state: "ready" } };
  await expect(page.getByText("The worker takes runs with these settings.")).toBeVisible();
  await expect(page.getByLabel("Pack after")).toHaveValue("");
  // In a sandbox, no limit is the sandbox's own size.
  await expect(page.getByLabel("CPUs")).toHaveAttribute("placeholder", "2");
});

test("a worker's priority is a whole number, also below zero, and shows in the list", async ({ page }) => {
  const state = await serve(page);
  await page.goto("/settings/workers/local");
  const priority = page.getByLabel("Priority");
  await expect(priority).toHaveValue("0");
  for (const wrong of ["", "high", "1.5", "101", "--1"]) {
    await priority.fill(wrong);
    await save(page).click();
    await expect(page.getByText("Priority must be a whole number from -100 to 100.").last()).toBeVisible();
  }
  expect(state.sent).toEqual([]);
  // The minus sign that a phone's keyboard or a copied text may have.
  await priority.fill("\u22125");
  await save(page).click();
  await expect(page.getByText("Changes saved").last()).toBeVisible();
  expect(state.sent).toEqual([{ priority: -5 }]);
  await page.goto("/settings/workers");
  await expect(page.getByRole("listitem").filter({ hasText: "Built-in worker" })).toContainText("priority -5");
  await expect(page.getByRole("listitem").filter({ hasText: "build-box" })).not.toContainText("priority");
});

test("the desktop app's one worker has no priority", async ({ page, context }) => {
  await setCookies(context, { "mock-mode": "local" });
  await serve(page, {}, "local");
  await page.goto("/settings/workers");
  await expect(page.getByLabel("Runs at once")).toBeVisible();
  await expect(page.getByLabel("Priority")).toHaveCount(0);
});

test("a refresh changes the other fields, never the one being typed in", async ({ page }) => {
  const state = await serve(page);
  await page.goto("/settings/workers/local");
  const cpus = page.getByLabel("CPUs");
  await cpus.fill("1.");
  state.worker = { ...state.worker, settings: { ...state.worker.settings!, slots: 9, cpus: 3 } };
  await expect(page.getByLabel("Runs at once")).toHaveValue("9");
  await polled(state);
  await expect(cpus).toHaveValue("1.");
  await expect(cpus).toBeFocused();
  await cpus.pressSequentially("5");
  await save(page).click();
  await expect(page.getByText("Changes saved").last()).toBeVisible();
  expect(state.sent).toEqual([{ cpus: 1.5 }]);

  // One that was put back is no edit any more.
  await cpus.fill("7");
  await cpus.fill("1.5");
  await page.getByLabel("Runs at once").focus();
  state.worker = { ...state.worker, settings: { ...state.worker.settings!, cpus: 4 } };
  await expect(cpus).toHaveValue("4");
  await expect(save(page)).toHaveCount(0);
});

test("what is wrong is said before it is sent, and by the server", async ({ page, allowed }) => {
  allowed.push(/400/);
  const state = await serve(page);
  await page.goto("/settings/workers/local");
  const bar = page.locator("form");
  for (const [label, value, message] of [
    ["Runs at once", "99", "Runs at once must be a whole number from 1 to 32."],
    ["Runs at once", "", "Runs at once must be a whole number from 1 to 32."],
    ["CPUs", "two", "CPUs per run must be from 0.25 to 256."],
    ["Memory", "0.1", "Memory per run must be at least 0.5 GB."],
    ["Default image", "-v /:/host", "The default image isn't a valid image name, like ubuntu:24.04."],
  ]) {
    await page.getByLabel(label).fill(value);
    await page.getByLabel(label).press("Enter");
    await expect(bar).toContainText(message);
    await page.getByRole("button", { name: "Discard" }).click();
    await expect(save(page)).toHaveCount(0);
  }
  expect(state.sent).toEqual([]);

  state.refuse = "Sign in with a browser to change this.";
  await page.getByLabel("CPUs").fill("2");
  await save(page).click();
  await expect(bar).toContainText("Sign in with a browser to change this.");
  await expect(page.getByLabel("CPUs")).toHaveValue("2");
});

test("sandbox and GPU: what is missing, and that they exclude each other", async ({ page }) => {
  const state = await serve(page);
  await page.goto("/settings/workers/local");
  const sandbox = page.getByRole("checkbox", { name: "Sandbox" });
  const gpu = page.getByRole("checkbox", { name: "GPU" });
  await expect(gpu).toBeDisabled();
  await expect(gpu).toHaveAccessibleDescription(/No NVIDIA GPU was found/);

  state.worker = {
    ...state.worker,
    capabilities: { ...capabilities, gpu: { available: true, detail: "NVIDIA GeForce RTX 3090" } },
  };
  await expect(gpu).toHaveAccessibleDescription(/Found: NVIDIA GeForce RTX 3090/);
  await gpu.check();
  await expect(sandbox).toBeDisabled();
  await expect(sandbox).toHaveAccessibleDescription(/Turn the GPU off first/);
  await gpu.uncheck();
  await sandbox.check();
  await expect(gpu).toBeDisabled();
  await expect(gpu).toHaveAccessibleDescription(/Turn the sandbox off first/);
  await page.getByRole("button", { name: "Discard" }).click();

  // One that is on although the machine lost it says so, and can only be turned off.
  state.worker = {
    ...state.worker,
    settings: { ...state.worker.settings!, sandbox: true },
    capabilities: { ...capabilities, sandbox: gone("This machine has no /dev/kvm.") },
  };
  await expect(sandbox).toBeChecked();
  await expect(sandbox).toBeEnabled();
  await expect(sandbox).toHaveAccessibleDescription(/no \/dev\/kvm/);
  await sandbox.uncheck();
  await expect(sandbox).toBeDisabled();
  await save(page).click();
  await expect.poll(() => state.sent).toEqual([{ sandbox: false }]);
});

test("what only a container can find out is no fault, and the page says how to get there", async ({ page }) => {
  const unknown = { ...gone("Not known yet."), unknown: true as const };
  const state = await serve(page, {
    settings: { runtime: "local" },
    capabilities: { ...capabilities, sandbox: unknown, gpu: unknown },
  });
  await page.goto("/settings/workers/local");
  await page.getByRole("radio", { name: /Containers/ }).check({ force: true });
  const sandbox = page.getByRole("checkbox", { name: "Sandbox" });
  await expect(sandbox).toBeDisabled();
  await expect(sandbox).toHaveAccessibleDescription(/is checked once containers run. Save with containers first.$/);
  await save(page).click();
  await expect(sandbox).toHaveAccessibleDescription(/is checked as soon as containers run.$/);
  await expect(sandbox).toBeDisabled();
  state.worker = { ...state.worker, status: { revision: 4, state: "ready" }, capabilities };
  await expect(sandbox).toBeEnabled();
});

test("a server without Docker: what is missing, and what works without it", async ({ page }) => {
  await serve(page, {
    capabilities: { ...capabilities, docker: gone("Docker isn't installed."), podman: gone("Podman isn't installed.") },
    status: { revision: 3, state: "problem", message: "Neither Docker nor Podman is installed." },
  });
  await page.goto("/settings/workers/local");
  await expect(page.getByText("Neither Docker nor Podman is installed.")).toBeVisible();
  await expect(page.getByText(/Install Docker or Podman on the worker's machine/)).toBeVisible();
  await expect(page.getByRole("radio", { name: /This machine/ })).toBeEnabled();
});

test("without containers there is no sandbox, and it is said", async ({ page }) => {
  const state = await serve(page, { settings: { sandbox: true } });
  await page.goto("/settings/workers/local");
  await page.getByLabel("CPUs").fill("nonsense");
  await page.getByRole("radio", { name: /This machine/ }).check({ force: true });
  await expect(page.getByText("The sandbox works only with containers, so saving turns it off too.")).toBeVisible();
  await expect(page.getByLabel("CPUs")).toHaveCount(0);
  // Changing one's mind brings it all back.
  await page.getByRole("radio", { name: /Containers/ }).check({ force: true });
  await expect(page.getByRole("checkbox", { name: "Sandbox" })).toBeChecked();
  await page.getByRole("radio", { name: /This machine/ }).check({ force: true });
  await save(page).click();
  await expect.poll(() => state.sent).toEqual([{ runtime: "local", sandbox: false }]);
});

test("without containers no files are kept, and their settings are neither shown nor sent", async ({ page }) => {
  const state = await serve(page);
  await page.goto("/settings/workers/local");
  await page.getByLabel("Keep for", { exact: true }).fill("nonsense");
  await page.getByRole("radio", { name: /This machine/ }).check({ force: true });
  await expect(page.getByText(/Without containers nothing is kept/)).toBeVisible();
  await expect(page.getByLabel("Keep for", { exact: true })).toHaveCount(0);
  await save(page).click();
  await expect.poll(() => state.sent).toEqual([{ runtime: "local" }]);
});

test("copies of repositories: a switch of its own, and what they take", async ({ page }) => {
  const GB = 1024 ** 3;
  const state = await serve(page, { sessionData: { sessions: 1, bytes: 2 * GB, copies: { count: 3, bytes: GB } } });
  await page.goto("/settings/workers/local");
  await expect(page.getByText("Now: 1 session, 2 GB; copies of 3 repositories, 1 GB.")).toBeVisible();
  const copies = page.getByRole("checkbox", { name: "Keep copies of repositories" });
  await expect(copies).not.toBeChecked();
  await copies.check();
  await save(page).click();
  await expect.poll(() => state.sent).toEqual([{ repositoryCopies: true }]);
  // Until then the form is disabled.
  await expect(page.getByText("Changes saved").last()).toBeVisible();
  await expect(copies).toBeChecked();
  // Without containers there are none; the choice stays for when they are back.
  await page.getByRole("radio", { name: /This machine/ }).check({ force: true });
  await expect(copies).toHaveCount(0);
  await save(page).click();
  await expect.poll(() => state.sent.at(-1)).toEqual({ runtime: "local" });
});

test("a save without an answer says so, keeps the edits, and the keyboard stays where it was", async ({ page, allowed }) => {
  allowed.push(/ERR_FAILED/);
  const state = await serve(page);
  await page.goto("/settings/workers/local");
  const cpus = page.getByLabel("CPUs");
  await page.route("**/api/workers/local/settings", (route) => route.abort());
  await cpus.fill("2");
  await cpus.press("Control+s");
  await expect(page.locator("form")).toContainText("The server doesn't answer. Check your connection and try again.");
  await expect(cpus).toHaveValue("2");
  await expect(cpus).toBeFocused();
  await page.unroute("**/api/workers/local/settings");
  await serve(page);
  await cpus.press("Control+s");
  await expect(page.getByText("Changes saved").last()).toBeVisible();
  await expect(cpus).toBeFocused();
  expect(state.sent).toEqual([]);
});

test("the form doesn't move while a save is applied", async ({ page }) => {
  const state = await serve(page);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/settings/workers/local");
    const top = async () => (await page.getByLabel("Runs at once").boundingBox())!.y;
    state.worker = { ...state.worker, status: { revision: state.worker.revision, state: "ready" } };
    await expect(page.getByText("The worker takes runs with these settings.")).toBeVisible();
    const before = await top();
    state.worker = { ...state.worker, revision: state.worker.revision + 1 };
    await expect(page.getByText("The worker is getting the new settings.")).toBeVisible();
    expect(await top()).toBe(before);
  }
});

test("the engine: what was found, and one that is missing can't be chosen", async ({ page }) => {
  const state = await serve(page);
  await page.goto("/settings/workers/local");
  await expect(page.getByText("Docker 29.1.3")).toBeVisible();
  await expect(page.getByText("There is no Podman on this machine.", { exact: true })).toBeVisible();
  await page.getByRole("combobox", { name: "Docker or Podman" }).click();
  await expect(page.getByRole("option", { name: "Podman" })).toHaveAttribute("aria-disabled", "true");
  await page.getByRole("option", { name: "Docker" }).click();
  await save(page).click();
  await expect.poll(() => state.sent).toEqual([{ engine: "docker" }]);
});

test("a worker that never connected is set up in advance", async ({ page }) => {
  await page.goto("/settings/workers/build-box");
  await expect(page.getByText("hasn't connected yet. You can set it up now")).toBeVisible();
  await expect(page.getByText("What the machine has isn't known yet.")).toBeVisible();
  const gpu = page.getByRole("checkbox", { name: "GPU" });
  await expect(gpu).toHaveAccessibleDescription(/isn't known yet/);
  await gpu.check();
  const sent = page.waitForRequest((request) => request.method() === "PATCH");
  await save(page).click();
  expect((await sent).postDataJSON()).toEqual({ gpu: true });
  await expect(page.getByText("Changes saved").last()).toBeVisible();
});

test("a new worker's command, for Docker and for Podman", async ({ page }) => {
  await page.route("**/api/workers", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 201, json: { worker: { ...workerList().workers[1], id: "second" }, token: "apexw_x" } })
      : route.fallback()
  );
  await page.goto("/settings/workers");
  await page.getByLabel("Name").fill("second");
  await page.getByRole("button", { name: "Add worker" }).click();
  const dialog = page.getByRole("dialog");
  const command = async () => (await dialog.locator("pre").innerText()).replace(/ \\\n\s*/g, " ");
  expect(await command()).toBe(
    "docker run -d --name apexbuild-worker --restart unless-stopped --stop-timeout 60 -v /var/run/docker.sock:/var/run/docker.sock -e APEX_SERVER_URL=http://localhost:4173 -e APEX_WORKER_TOKEN=apexw_x ghcr.io/daethalus/apexbuild worker"
  );
  await expect(dialog).toContainText("It lets the worker, not the agents, control Docker on that machine");
  await dialog.getByRole("button", { name: "Podman" }).click();
  expect(await command()).toContain("-v /run/podman/podman.sock:/var/run/docker.sock ");
});

test("unsaved settings are still there after another page", async ({ page }) => {
  await page.goto("/settings/workers/local");
  await page.getByLabel("CPUs").fill("2");
  await page.getByRole("link", { name: "GitHub App" }).first().click();
  await expect.poll(() => pathOf(page)).toBe("/settings/github-app");
  await page.goBack();
  await expect(page.getByLabel("CPUs")).toHaveValue("2");
  await expect(page.getByText("You have unsaved changes")).toBeVisible();
});

test("a server's workers have no switch for full access", async ({ page }) => {
  await serve(page, { settings: { runtime: "local" } });
  await page.goto("/settings/workers/local");
  await expect(page.getByRole("radio", { name: /This machine/ })).toBeChecked();
  await expect(page.getByText(/full access/i)).toHaveCount(0);
});

test("the settings search finds it", async ({ page }) => {
  await page.goto("/settings/github-app");
  await page.getByLabel("Search settings").fill("sandbox");
  await page.getByLabel("Search settings").press("Enter");
  await expect.poll(() => pathOf(page)).toBe("/settings/workers");
});

test.describe("the desktop app", () => {
  test.beforeEach(({ context }) => setCookies(context, { "mock-mode": "local" }));

  test("has a page for this computer alone", async ({ page }) => {
    const state = await serve(page, {}, "local");
    await page.goto("/tasks");
    await page.getByRole("button", { name: /account menu/ }).click();
    await page.getByRole("menuitem", { name: "Computer settings" }).click();
    await expect.poll(() => pathOf(page)).toBe("/settings/workers");
    await expect(page.getByRole("heading", { name: "This computer" })).toBeVisible();
    await expect(page.getByRole("link", { name: "This computer" }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Add worker" })).toHaveCount(0);
    await expect(page.getByRole("main")).not.toContainText(/organization|\bworkers?\b/i);
    await page.getByRole("radio", { name: /Containers/ }).check({ force: true });
    await expect(page.getByText(/ApexBuild's image is downloaded: more than 600 MB/)).toBeVisible();
    await save(page).click();
    await expect.poll(() => state.sent).toEqual([{ runtime: "container" }]);

    await page.goto("/settings/workers/local");
    await expect.poll(() => pathOf(page)).toBe("/settings/workers");
  });

  test("says what to install without Docker", async ({ page }) => {
    const without = { ...capabilities, docker: gone("Docker isn't installed."), podman: gone("Podman isn't installed.") };
    const state = await serve(page, { capabilities: { ...without, platform: "win32" } }, "local");
    await page.goto("/settings/workers");
    await expect(page.getByText(/Install Docker Desktop, or start it if you have it. It needs WSL/)).toBeVisible();
    await expect(page.getByRole("radio", { name: /Containers/ })).toBeDisabled();
    state.worker = { ...state.worker, capabilities: { ...without, platform: "darwin" } };
    await expect(page.getByText("Install Docker Desktop or Podman Desktop, or start it if you have it.")).toBeVisible();
    await expect(page.getByText(/WSL/)).toHaveCount(0);
    state.worker = { ...state.worker, capabilities };
    await expect(page.getByRole("radio", { name: /Containers/ })).toBeEnabled();
  });

  test("full access is a switch for agents that run directly on it", async ({ page }) => {
    const state = await serve(page, {}, "local");
    await page.goto("/settings/workers");
    const box = page.getByRole("checkbox", { name: "Full access to this computer" });
    await expect(box).not.toBeChecked();
    await expect(box).toHaveAccessibleDescription(/work only in their own working folders/);
    await box.check();
    await expect(box).toHaveAccessibleDescription(/Every agent can read, change and delete anything you can/);
    await save(page).click();
    await expect.poll(() => state.sent).toEqual([{ fullAccess: true }]);
    await expect(page.getByText("Changes saved").last()).toBeVisible();

    // Containers have no use for it: choosing them turns it off.
    await page.getByRole("radio", { name: /Containers/ }).check({ force: true });
    await expect(box).toHaveCount(0);
    await expect(page.getByText(/so saving turns it off too/)).toBeVisible();
    await save(page).click();
    await expect.poll(() => state.sent[1]).toEqual({ runtime: "container", fullAccess: false });
    const direct = page.getByRole("radio", { name: /Directly on this computer/ });
    await expect(direct).toBeEnabled();
    await direct.check({ force: true });
    await expect(box).not.toBeChecked();
  });
});

test("nothing is cut off on a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await serve(page, {
    settings: { sandbox: true },
    status: { revision: 3, state: "problem", message: "A long message about /a/very/long/path/without/any/spaces/at/all/that/could/widen/the/page." },
  });
  for (const path of ["/settings/workers", "/settings/workers/local", "/acme/image"]) {
    await page.goto(path);
    await expect(page.getByText(/Built-in worker/).first()).toBeVisible();
    // Neither the page nor what scrolls in it is wider than the screen; the strip of sections may be.
    const wide = await page.evaluate(() =>
      [...document.querySelectorAll("main, main *")]
        .filter((element) => !element.closest("nav, .sr-only") && element.checkVisibility() && element.getBoundingClientRect().right > innerWidth + 1)
        .map((element) => element.outerHTML.slice(0, 120))
    );
    expect(wide).toEqual([]);
  }
});
