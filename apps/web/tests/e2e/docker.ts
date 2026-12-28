// A server whose machine has a `docker` command: the container provider's fake
// (packages/provider-container/tests/fake-docker.ts), put first in its PATH. The
// server, its worker, the provider with its command-line adapter and the runners
// are the real ones; a container is a process with a folder for each volume.
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Page } from "@playwright/test";

import type { SessionDetail } from "@apex/protocol/sessions";
import type { WorkerInfo, WorkersResponse } from "@apex/protocol/workers";
import type { WorkspaceImage } from "@apex/protocol/workspace-image";
import type { WorkerSettingsPatch } from "@apex/protocol/worker-settings";

import { FakeDocker } from "../../../../packages/provider-container/tests/fake-docker.ts";

import { Api, expect, openBrowser, PASSWORD, script, type Step, type Team, test as base, Watch } from "./app.ts";
import { type Mode, type RunningServer, startServer } from "./server.ts";

const root = path.resolve(import.meta.dirname, "../../../..");

/** Heartbeats, retries and starting runners add up on a busy machine. */
export const SLOW = { timeout: 60_000 };

/** In the server's environment, as an operator's own key would be: no command line may show it. */
export const SERVER_KEY = "sk-e2e-operators-own-key";

export class Machine {
  readonly docker: FakeDocker;
  readonly server: RunningServer;
  /** The server's first person: its admin. In `local` mode its owner. */
  readonly api: Api;
  readonly page: Page;
  readonly watch: Watch;

  constructor(parts: Pick<Machine, "docker" | "server" | "api" | "page" | "watch">) {
    ({ docker: this.docker, server: this.server, api: this.api, page: this.page, watch: this.watch } = parts);
  }

  worker = async (id = "local"): Promise<WorkerInfo> =>
    (await this.api.get<WorkersResponse>("/api/workers")).workers.find((worker) => worker.id === id)!;

  settings = (patch: WorkerSettingsPatch, id = "local") => this.api.patch<WorkerInfo>(`/api/workers/${id}/settings`, patch);

  /** Waits until the worker runs agents by its latest settings. */
  async ready(id = "local"): Promise<void> {
    await expect
      .poll(async () => {
        const { status, revision, online } = await this.worker(id);
        return online && status?.revision === revision ? `${status.state} ${status.message ?? ""}`.trim() : "not yet";
      }, SLOW)
      .toBe("ready");
  }

  /** A workspace with an agent, and nothing chosen for it. */
  async team(): Promise<Team> {
    const team = await this.api.workspace();
    await this.api.agent(team.slug, "Lead");
    return team;
  }

  async session(team: Team): Promise<Session> {
    const { session } = await this.api.post<{ session: { id: string } }>("/api/sessions", { workspace: team.slug, title: "Work" });
    return new Session(this, session.id);
  }

  /** Set by the fixture: `apexbuild worker`, on a machine of its own. */
  startWorker!: (token: string) => Promise<FakeDocker>;

  image = (team: Team) => this.api.get<WorkspaceImage>(`/api/workspaces/${team.slug}/image`);
  chooseImage = (team: Team, source: WorkspaceImage["source"]) =>
    this.api.send<WorkspaceImage>("PUT", `/api/workspaces/${team.slug}/image`, source);
  imageLog = async (team: Team, worker = "local") =>
    (await this.api.get<{ log: string }>(`/api/workspaces/${team.slug}/image/log?worker=${worker}`)).log;

  /** Every argument \`docker\` was given, and what it says about each container and volume. */
  async visible(): Promise<string> {
    const { engine } = this.docker;
    const inspected = [];
    for (const [kind, names] of [["container", engine.containers.keys()], ["volume", engine.volumes.keys()]] as const) {
      for (const name of names) inspected.push(await engine.run([kind, "inspect", name]).then(({ stdout }) => stdout, () => ""));
    }
    return JSON.stringify([engine.calls, inspected]);
  }
}

/** A session through the API. */
export class Session {
  constructor(
    private readonly machine: Machine,
    readonly id: string
  ) {}

  get = async () => (await this.machine.api.get<{ session: SessionDetail }>(`/api/sessions/${this.id}`)).session;

  send = (...steps: Step[]) => this.machine.api.post(`/api/sessions/${this.id}/runs`, { message: script(...steps) });

  /** Waits for the end of its run and gives the last reply. */
  async reply(): Promise<string> {
    let session!: SessionDetail;
    await expect
      .poll(async () => {
        session = await this.get();
        return session.activeRun ? (session.activeRun.waiting ?? session.activeRun.status) : session.lastRun?.status;
      }, SLOW)
      .toBe("completed");
    return session.messages.at(-1)!.versions[0]!;
  }

  /** Send, and wait for the reply. */
  async ask(...steps: Step[]): Promise<string> {
    await this.send(...steps);
    return this.reply();
  }

  /** Waits until the session says \`what\` about why its run waits. */
  waits = (what: string | RegExp) =>
    expect
      .poll(async () => {
        const run = (await this.get()).activeRun;
        return run ? (run.waiting ?? run.status) : "no run";
      }, SLOW)
      .toMatch(what);

  /** Waits until its run has replied this much. */
  works = (reply: string) =>
    expect
      .poll(async () => {
        const last = (await this.get()).messages.at(-1);
        return last?.role === "assistant" ? last.versions[0] : "";
      }, SLOW)
      .toContain(reply);
}

type Options = { mode?: Mode; env?: Record<string, string>; docker?: (docker: FakeDocker) => unknown };

export const test = base.extend<{ machine: (options?: Options) => Promise<Machine> }>({
  /** Starts a server on a machine with Docker, and signs its first person in. */
  machine: async ({ browser }, use, info) => {
    const started: Machine[] = [];
    const cleanups: (() => Promise<unknown>)[] = [];
    const newDocker = () => {
      const docker = new FakeDocker({ app: { runner: path.join(root, "packages/runner/dist") } });
      cleanups.unshift(() => docker.cleanup());
      return docker;
    };
    const pathWith = (docker: FakeDocker) => `${docker.bin}${path.delimiter}${process.env.PATH}`;
    await use(async ({ mode = "server", env = {}, docker: prepare } = {}) => {
      const docker = newDocker();
      await docker.up();
      await prepare?.(docker);
      const server = await startServer({
        mode,
        env: { PATH: pathWith(docker), OPENCODE_API_KEY: SERVER_KEY, ...env },
      });
      cleanups.unshift(() => server.stop());
      const watch = new Watch(server.url);
      const context = await openBrowser(browser, server, watch);
      cleanups.unshift(() => context.close());
      const api = new Api(context.request, server.url);
      const page = await context.newPage();
      if (mode === "local") await page.goto(`/api/auth/local?token=${server.launchToken}`);
      else await api.post("/api/auth/register", { name: "Admin", email: "admin@example.com", password: PASSWORD });
      const machine = new Machine({ docker, server, api, page, watch });
      machine.startWorker = async (token) => {
        const docker = newDocker();
        await docker.up();
        const home = await mkdtemp(path.join(tmpdir(), "apex-e2e-worker-"));
        const child = spawn(process.execPath, [path.join(root, "apps/server/dist/index.js"), "worker"], {
          cwd: home,
          env: {
            PATH: pathWith(docker),
            HOME: home,
            TMPDIR: home,
            APEX_SERVER_URL: server.url,
            APEX_WORKER_TOKEN: token,
            APEX_ENABLE_SCRIPTED_RUNTIME: "1",
          },
          stdio: "ignore",
        });
        const exited = new Promise((resolve) => child.once("exit", resolve));
        cleanups.unshift(async () => {
          child.kill("SIGTERM");
          await exited;
          await rm(home, { recursive: true, force: true, maxRetries: 5 });
        });
        return docker;
      };
      started.push(machine);
      return machine;
    });
    for (const { server, docker } of started) {
      if (info.status === info.expectedStatus) continue;
      await info.attach("server output", { body: server.output(), contentType: "text/plain" });
      await info.attach("docker calls", { body: docker.engine.calls.map((args) => args.join(" ")).join("\n"), contentType: "text/plain" });
    }
    // The last one started first: servers and workers before the docker they use.
    for (const cleanup of cleanups) await cleanup();
    for (const { watch } of started) expect(watch.problems).toEqual([]);
  },
});

export { expect };
