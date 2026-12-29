// A `docker` command for the packaged app, in front of provider-container's fake
// engine: its containers are local processes that run the app's own runner.
// Like the real one, containers live on when the client is killed.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

import { FakeEngine } from "../../../packages/provider-container/tests/fake-engine.ts";

const CLIENT = `#!${process.execPath}
const socket = require("node:net").connect(process.env.DOCKER_HOST.slice("unix://".length));
const send = (message) => socket.write(JSON.stringify(message) + "\\n");
send({ args: process.argv.slice(2) });
process.stdin.on("data", (chunk) => send({ input: chunk.toString("base64") })).on("end", () => send({ end: true }));
require("node:readline").createInterface({ input: socket }).on("line", (line) => {
  const { out, err, exit } = JSON.parse(line);
  if (out) process.stdout.write(out);
  if (err) process.stderr.write(err);
  if (exit !== undefined) (process.exitCode = exit), socket.destroy(), process.stdin.destroy();
});
socket.on("error", () => { console.error("Cannot connect to the Docker daemon."); process.exit(1); });
`;

/** @param {{ image: string, runnerDir: string }} options the only image the registry has, and the runner it holds */
export async function startFakeDocker({ image, runnerDir }) {
  const directory = mkdtempSync(path.join(tmpdir(), "apex-docker-"));
  const bin = path.join(directory, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "docker"), CLIENT);
  chmodSync(path.join(bin, "docker"), 0o755);

  const engine = new FakeEngine("docker");
  engine.registry.set(image, { env: { APEX_RUNNER_ENTRY: "/app/runner/index.js" } });
  const state = { hangPulls: false };
  engine.before = (args) => {
    const [command] = args;
    if (command === "version") return { code: 0, stdout: JSON.stringify({ Server: { Version: "29.0.0" } }) };
    if (command === "info") return { code: 0, stdout: JSON.stringify({ OSType: "linux" }) };
    if (command === "pull" && state.hangPulls) return new Promise(() => {});
    // The volume was filled with the fake engine's stand-in for the runner.
    if (command === "create" && args.includes("build.apex.role=run")) {
      for (const { dir } of engine.volumes.values()) {
        const runner = path.join(dir, "current/runner");
        if (!existsSync(runner)) continue;
        rmSync(runner, { recursive: true });
        symlinkSync(runnerDir, runner);
      }
    }
  };

  const server = net.createServer((client) => {
    client.on("error", () => {});
    const send = (message) => client.writable && client.write(`${JSON.stringify(message)}\n`);
    let running;
    createInterface({ input: client }).on("line", (line) => {
      const { args, input, end } = JSON.parse(line);
      if (args) {
        running = engine.start(args);
        running.stdout.setEncoding("utf8").on("data", (out) => send({ out }));
        running.stderr.setEncoding("utf8").on("data", (err) => send({ err }));
        void running.exited.then(({ code }) => send({ exit: code }));
      }
      if (input) running.stdin.write(Buffer.from(input, "base64"));
      if (end) running.stdin.end();
    });
    client.on("close", () => running?.stdin.end());
  });
  const socket = path.join(directory, "docker.sock");
  await new Promise((resolve) => server.listen(socket, resolve));

  return {
    engine,
    state,
    /** For the app. The shell can't say its `PATH`, so this `docker` comes first. */
    env: { PATH: `${bin}:${process.env.PATH}`, SHELL: "/bin/false", DOCKER_HOST: `unix://${socket}` },
    async close() {
      server.close();
      await engine.cleanup();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
