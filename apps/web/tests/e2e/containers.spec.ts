// Agents in containers, from the browser to the `docker` command line and back
// (docs/runtimes.md). Docker itself is a fake (`docker.ts`).
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

import { expect, type Machine, SERVER_KEY, SLOW, test } from "./docker.ts";
import { composer, gate, openBrowser, PASSWORD, say, script, type Team, Api } from "./app.ts";
import { GIT_TOKEN, startGitServer } from "./git-server.ts";

test.describe.configure({ timeout: 240_000 });

/** Which image a run is in: each of the tests' has its own FROM_IMAGE; ApexBuild's says "yes". */
const IMAGE = { shell: "echo image=$FROM_IMAGE" };

/** The team's repository on a git host of this machine, which Ada has access to. */
async function repository(m: Machine, team: Team, host: Awaited<ReturnType<typeof startGitServer>>) {
  const credential = { name: "Host", host: host.host, username: "ada", token: GIT_TOKEN };
  await m.api.post("/api/account/git-credentials", credential);
  await m.api.post(`/api/workspaces/${team.slug}/repositories`, { url: host.url });
}

test("a new server runs its first session in a container, and shows no secret to Docker", async ({ machine }) => {
  const m = await machine();
  await m.ready();
  const team = await m.team();
  await m.api.send("PUT", `/api/workspaces/${team.slug}/environment-variables/SPEECH_KEY`, { value: "speech-key-value" });
  const session = await m.session(team);
  const hold = gate(m.server);
  await session.send(
    { environment: true },
    { shell: "echo runner=$APEX_DATA_DIR speech=${#SPEECH_KEY} server=${#OPENCODE_API_KEY}" },
    hold.step,
    { reply: "Done." }
  );
  await session.works("server=");
  // While it is there.
  const [container] = m.docker.engine.withRole("run");
  expect(container.status).toBe("running");
  const visible = await m.visible();
  await hold.open();
  const reply = await session.reply();
  expect(reply).toContain("You run in a sandbox of your own, a container, as root");
  expect(reply).toContain(`speech=${"speech-key-value".length} server=${SERVER_KEY.length}`);

  const { token } = JSON.parse(m.docker.inputs.get(container.name)!) as { token: string };
  expect(token.length).toBeGreaterThan(30);
  for (const secret of [token, SERVER_KEY, "speech-key-value"]) expect(visible).not.toContain(secret);
  expect(Object.values(m.docker.clientEnv)).not.toContain(SERVER_KEY);
  await expect.poll(() => m.docker.engine.withRole("run").length, SLOW).toBe(0);
});

test("a session's files stay for its next message, also packed, and go with it", async ({ machine }) => {
  const m = await machine();
  await m.ready();
  const team = await m.team();
  const session = await m.session(team);
  /** A run elsewhere: after it the worker reports its files, and gets told what to do. */
  const report = async () => (await m.session(team)).ask({ reply: "Hi." });

  expect(await session.ask({ shell: "ls; mkdir -p app/node_modules && echo kept > app/node_modules/x; echo made" })).toBe("made");
  expect(await session.ask({ environment: true }, { shell: "cat app/node_modules/x" })).toMatch(/still has the files[\s\S]*kept$/);
  expect(readdirSync(m.docker.files(session.id)!)).toContain("app");

  await m.api.patch(`/api/sessions/${session.id}`, { archived: true });
  await report();
  await expect.poll(() => m.docker.files(session.id, "archive"), SLOW).toBeTruthy();
  await expect.poll(() => m.docker.files(session.id), SLOW).toBeUndefined();
  await m.api.patch(`/api/sessions/${session.id}`, { archived: false });
  expect(await session.ask({ environment: true }, { shell: "cat app/node_modules/x" })).toMatch(/still has the files[\s\S]*kept$/);
  expect(m.docker.files(session.id, "archive")).toBeUndefined();

  const { dir } = [...m.docker.engine.volumes.values()].find((volume) => volume.dir === m.docker.files(session.id))!;
  await m.api.send("DELETE", `/api/sessions/${session.id}`);
  await report();
  await expect.poll(() => m.docker.files(session.id), SLOW).toBeUndefined();
  expect(existsSync(dir)).toBe(false);
});

test("copies of repositories: a new session borrows its clone of a private one, and has its old files at hand", async ({ machine }) => {
  const host = await startGitServer();
  try {
    const m = await machine();
    await m.ready();
    const team = await m.team();
    await repository(m, team, host);
    await host.commit({ "README.md": "# The second version\n" });
    const clone = { tool: "clone_repository", input: { repository: "web" } };
    /** What a clone lacks, and from where it borrows. The agent has no access to the host. */
    const look = {
      shell:
        "cd web && echo own=$(git count-objects | cut -d' ' -f1) borrows=$(cat .git/objects/info/alternates 2>/dev/null | wc -l) blame=$(git blame -s README.md 2>/dev/null | wc -l) old=$(git show HEAD~1:README.md 2>/dev/null)",
    };
    expect(await (await m.session(team)).ask(clone, look)).toMatch(/borrows=0 .*old=$/);

    await m.settings({ repositoryCopies: true });
    // It counts at once. The first run after it makes the copy, beside itself.
    const copies = async () => (await m.worker()).sessionData?.copies?.count ?? 0;
    expect(await (await m.session(team)).ask({ reply: "Hi." })).toBe("Hi.");
    await expect.poll(copies, SLOW).toBe(1);

    const session = await m.session(team);
    expect(await session.ask(clone, look)).toMatch(/own=0 borrows=1 blame=1 old=# Web$/);
    const visible = await m.visible();
    for (const secret of [GIT_TOKEN, Buffer.from(`ada:${GIT_TOKEN}`).toString("base64")]) expect(visible).not.toContain(secret);

    // Off again it goes, but not before the last session that borrows from it.
    await m.settings({ repositoryCopies: false });
    expect(await (await m.session(team)).ask({ reply: "Hi." })).toBe("Hi.");
    await expect.poll(copies, SLOW).toBe(1);
    await m.api.send("DELETE", `/api/sessions/${session.id}`);
    expect(await (await m.session(team)).ask({ reply: "Hi." })).toBe("Hi.");
    await expect.poll(copies, { timeout: 120_000 }).toBe(0);
    expect([...m.docker.engine.volumes.keys()].filter((name) => name.includes("-repository-"))).toEqual([]);
  } finally {
    await host.close();
  }
});

test("a workspace's image from a registry: the run waits for it, then runs in it", async ({ machine }) => {
  const m = await machine();
  const { engine } = m.docker;
  engine.registry.set("docker.io/library/node:24", { env: { FROM_IMAGE: "node" } });
  let pull!: () => void;
  const held = new Promise<void>((resolve) => (pull = resolve));
  const answer = engine.before!;
  engine.before = async (args, io) => {
    if (args[0] === "pull") await held;
    return answer(args, io);
  };
  await m.ready();
  const team = await m.team();
  await m.chooseImage(team, { kind: "registry", image: "node:24" });
  const session = await m.session(team);
  await session.send(IMAGE);
  await session.waits("The workspace's image is being pulled. This run is queued and starts when that is done.");
  pull();
  expect(await session.reply()).toBe("image=node");
  // Another workspace's runs stay in ApexBuild's.
  expect(await (await m.session(await m.team())).ask(IMAGE)).toBe("image=yes");
});

test("a workspace's image from a Dockerfile: built, built again for a new commit, kept when that fails", async ({ machine }) => {
  const host = await startGitServer();
  try {
    const m = await machine();
    m.docker.engine.registry.set("docker.io/library/debian:trixie", { env: {} });
    await m.ready();
    const team = await m.team();
    await repository(m, team, host);
    const hold = gate(m.server);
    const wait = `while [ ! -e ${(hold.step as { waitForFile: string }).waitForFile} ]; do sleep 0.1; done`;
    const first = await host.commit({
      Dockerfile: `FROM debian:trixie\nENV FROM_IMAGE=first\nCOPY README.md /\nRUN echo Installing things && ${wait}\n`,
    });
    await m.chooseImage(team, { kind: "dockerfile", repository: "web", dockerfile: "Dockerfile", context: ".", branch: null });
    const session = await m.session(team);
    await session.send(IMAGE);
    await session.waits("The workspace's image is being built. This run is queued and starts when that is done.");
    await expect.poll(() => m.imageLog(team), SLOW).toContain("Installing things");
    await hold.open();
    expect(await session.reply()).toBe("image=first");
    expect((await m.image(team)).workers).toMatchObject([{ workerId: "local", state: "ready", commit: first }]);

    // A worker looks at the branch at once when it starts anew, and every ten minutes.
    const second = await host.commit({ Dockerfile: "FROM debian:trixie\nENV FROM_IMAGE=second\n" });
    await m.settings({ cpus: 1 });
    await expect.poll(async () => (await m.image(team)).workers[0]?.commit, SLOW).toBe(second);
    expect(await session.ask(IMAGE)).toBe("image=second");

    await host.commit({ Dockerfile: "FROM debian:trixie\nENV FROM_IMAGE=third\nRUN echo No package nope && exit 100\n" });
    await m.settings({ cpus: 2 });
    await expect.poll(async () => (await m.image(team)).workers[0]?.error ?? "", SLOW).toContain("exit code: 100");
    expect((await m.image(team)).workers).toMatchObject([{ state: "ready", commit: second }]);
    expect(await m.imageLog(team)).toContain("No package nope");
    expect(await session.ask(IMAGE)).toBe("image=second");
    expect(await m.visible()).not.toContain(GIT_TOKEN);
  } finally {
    await host.close();
  }
});

test("settings changed during a run count from the next one, and a worker can be turned off", async ({ machine }) => {
  const m = await machine();
  await m.ready();
  const team = await m.team();
  const [going, next] = [await m.session(team), await m.session(team)];
  const hold = gate(m.server);
  await going.send({ reply: "Going." }, hold.step, { reply: "Finished." });
  await going.works("Going.");

  await m.settings({ cpus: 1.5, memoryMib: 1024 });
  await m.ready();
  expect(await next.ask({ reply: "Hi." })).toBe("Hi.");
  const created = m.docker.engine.calls.filter(([command, ...args]) => command === "create" && args.includes("build.apex.role=run"));
  expect(created.map((args) => args.includes("--cpus"))).toEqual([false, true]);
  expect(created[1]).toEqual(expect.arrayContaining(["--cpus", "1.5"]));

  await m.settings({ enabled: false });
  await next.send({ reply: "Hi again." });
  await next.waits(/^The worker is turned off\./);
  await hold.open();
  expect(await going.reply()).toMatch(/^Going\.\s+Finished\.$/);
  expect((await next.get()).activeRun?.status).toBe("queued");
  await m.settings({ enabled: true });
  expect(await next.reply()).toBe("Hi again.");
});

test("Docker stops and comes back: the run waits, says why, and starts then", async ({ machine }) => {
  const m = await machine();
  await m.ready();
  const team = await m.team();
  const session = await m.session(team);
  expect(await session.ask({ reply: "Before." })).toBe("Before.");
  await m.docker.down();
  await session.send({ reply: "After." });
  await session.waits(/^The worker has a problem and takes no runs: .*Docker.* A server admin can change how agents run in Server settings → Workers\.$/);
  expect((await m.worker()).status?.state).toBe("problem");
  await m.docker.up();
  expect(await session.reply()).toBe("After.");
  expect((await session.get()).messages).toHaveLength(4);
});

test("a server without Docker: its admin is led to the settings, a member told whom to ask", async ({ machine, browser }) => {
  const m = await machine({ docker: (docker) => (docker.installed = false) });
  const { page } = m;
  const team = await m.team();
  await page.goto("/sessions");
  await say(page, script({ title: "First" }, { reply: "It runs." }));
  const notice = page.getByRole("status").filter({ hasText: "Neither Docker nor Podman is installed." });
  await expect(notice).toBeVisible(SLOW);

  await m.api.patch("/api/registration", { registrationOpen: true });
  const context = await openBrowser(browser, m.server, m.watch);
  const bob = new Api(context.request, m.server.url);
  await bob.post("/api/auth/register", { name: "Bob", email: "bob@example.com", password: PASSWORD });
  const { user } = await bob.get<{ user: { id: string } }>("/api/auth/me");
  await m.api.post(`/api/organizations/${team.organizationId}/members`, { userId: user.id, role: "member" });
  await bob.agent(team.slug, "Bob's");
  const theirs = await context.newPage();
  await theirs.goto("/sessions");
  await say(theirs, script({ reply: "Bob's too." }));
  await expect(theirs.getByText("A server admin can change how agents run in Server settings → Workers.")).toBeVisible(SLOW);
  await expect(theirs.getByRole("status").getByRole("link")).toHaveCount(0);

  await notice.getByRole("link", { name: "Server settings → Workers" }).click();
  await page.getByRole("link", { name: "Built-in worker" }).click();
  await expect(page.getByText("Containers need Docker or Podman")).toBeVisible();
  await page.getByRole("radio", { name: /This machine/ }).check({ force: true });
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("The worker takes runs with these settings.")).toBeVisible(SLOW);
  await page.goto("/sessions");
  await page.getByRole("link", { name: /First/ }).first().click();
  await expect(page.getByText("It runs.", { exact: true })).toBeVisible(SLOW);
  await expect(composer(page)).toBeEnabled();
  await expect(theirs.getByText("Bob's too.", { exact: true })).toBeVisible(SLOW);
  await context.close();
});

test("the settings page: the sandbox once containers run, and the worker applies what is saved", async ({ machine }) => {
  const m = await machine({
    docker(docker) {
      docker.engine.images.clear();
      docker.kvm = true;
    },
  });
  const { page } = m;
  await m.settings({ runtime: "local" });
  await m.ready();
  await page.goto("/settings/workers/local");
  await page.getByRole("radio", { name: /Containers/ }).check({ force: true });
  const sandbox = page.getByRole("checkbox", { name: "Sandbox" });
  await expect(sandbox).toBeDisabled();
  await expect(sandbox).toHaveAccessibleDescription(/Save with containers first\.$/, SLOW);
  await page.getByRole("button", { name: "Save changes" }).click();
  // There is no image of ApexBuild's yet, neither here nor in a registry.
  await expect(page.getByText("It takes no new runs until this is solved.")).toBeVisible(SLOW);
  m.docker.engine.addApexImage("apexbuild:dev");
  await expect(page.getByText("The worker takes runs with these settings.")).toBeVisible(SLOW);
  await expect(sandbox).toBeEnabled(SLOW);
  await page.getByLabel("CPUs").fill("0.5");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("The worker is getting the new settings.")).toBeVisible();
  await expect(page.getByText("The worker takes runs with these settings.")).toBeVisible(SLOW);
  const session = await m.session(await m.team());
  await session.ask({ reply: "Hi." });
  expect(m.docker.engine.calls.findLast(([command, ...args]) => command === "create" && args.includes("build.apex.role=run"))).toEqual(
    expect.arrayContaining(["--cpus", "0.5"])
  );
});

test("the image page: choose a Dockerfile, watch it build and read its log", async ({ machine }) => {
  const host = await startGitServer();
  try {
    const m = await machine();
    m.docker.engine.registry.set("docker.io/library/debian:trixie", { env: {} });
    const team = await m.team();
    await repository(m, team, host);
    const hold = gate(m.server);
    const wait = `while [ ! -e ${(hold.step as { waitForFile: string }).waitForFile} ]; do sleep 0.1; done`;
    await host.commit({ "docker/Dockerfile": `FROM debian:trixie\nRUN echo Installing things && ${wait}\nRUN echo Almost there\n` });
    const { page } = m;
    await page.goto(`/${team.slug}/settings/image`);
    await page.getByRole("radio", { name: /^Dockerfile/ }).check({ force: true });
    await page.getByRole("textbox", { name: "Dockerfile" }).fill("docker/Dockerfile");
    await page.getByRole("button", { name: "Save changes" }).click();
    const row = page.getByRole("list", { name: "The image on each worker" }).getByRole("listitem");
    await expect(row).toContainText("Building", SLOW);
    await row.getByRole("button", { name: "Show the log of Built-in worker" }).click();
    const log = page.getByRole("dialog").getByRole("log");
    await expect(log).toContainText("Installing things", SLOW);
    await hold.open();
    await expect(log).toContainText("Almost there", SLOW);
    await expect(log).toContainText("Ready after", SLOW);
    await page.getByRole("dialog").getByRole("button", { name: "Close" }).first().click();
    await expect(row).toContainText("Ready", SLOW);
  } finally {
    await host.close();
  }
});

test("the desktop app starts without containers, and goes to them and back", async ({ machine }) => {
  const m = await machine({ mode: "local" });
  await m.ready();
  expect((await m.worker()).settings.runtime).toBe("local");
  const { page } = m;
  const team = await m.team();
  const session = await m.session(team);
  expect(await session.ask({ shell: "echo image=[$FROM_IMAGE]" })).toBe("image=[]");
  expect(m.docker.engine.withRole("run")).toEqual([]);
  for (const [name, reply] of [["Containers", "image=[yes]"], ["Directly on this computer", "image=[]"]] as const) {
    await page.goto("/settings/workers");
    await page.getByRole("radio", { name: new RegExp(name) }).check({ force: true });
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("This computer takes runs with these settings.")).toBeVisible(SLOW);
    expect(await session.ask({ shell: "echo image=[$FROM_IMAGE]" })).toBe(reply);
  }
});

test("an external worker runs agents in the containers of its own machine", async ({ machine }) => {
  const m = await machine();
  await m.settings({ enabled: false });
  const { token } = await m.api.post<{ token: string }>("/api/workers", { name: "far" });
  const docker = await m.startWorker(token);
  await m.ready("far");
  const session = await m.session(await m.team());
  // The server's own key is the server machine's alone.
  expect(await session.ask({ shell: "echo $FROM_IMAGE server=$OPENCODE_API_KEY && touch here" })).toBe("yes server=");
  expect(existsSync(path.join(docker.files(session.id)!, "here"))).toBe(true);
  expect(m.docker.files(session.id)).toBeUndefined();
  const run = docker.engine.calls.find(([command, ...args]) => command === "create" && args.includes("build.apex.role=run"))!;
  const { token: runToken } = JSON.parse([...docker.inputs.values()].find((input) => input.includes('"token"'))!) as { token: string };
  expect(run).toBeTruthy();
  for (const secret of [token, runToken]) expect(JSON.stringify(docker.engine.calls)).not.toContain(secret);
  expect(Object.values(docker.clientEnv)).not.toContain(token);
});
