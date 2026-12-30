// A run's command, on the runtime volume's Node in the workspace's image.
//
// - takes `{ token, env, timeoutMs, relay, extraCa }` from stdin: neither the
//   token nor a model credential is in the container's configuration;
// - listens on the container's loopback and passes each connection on to the
//   worker's relay, a Unix socket in a mounted directory;
// - starts the runner with the token on its stdin and exits with its status;
// - ends the run at its deadline, for when no worker is left to do it.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { constants } from "node:os";

// Tests run this file outside of a container, below a directory of their own.
const root = process.env.APEX_TEST_ROOT ?? "";
const home = `${root}/opt/apex/current`;
const workdir = `${root}/workspace`;
/** Where the provider mounts the worker's copies of repositories, if the run gets any. */
const copies = `${root}/opt/apex-repositories`;
/** Where the workspace's image has repositories ready, if it does. */
const prepared = `${root}/opt/apex-workspace`;
const relaySocket = `${root}/run/apex/relay.sock`;
/** The worker ends the run first when it is there. */
const GRACE_MS = 5_000;
const STDIN_WAIT_MS = 60_000;

// An agent's `pkill node` shouldn't end its own run.
process.title = "apex-launch";

function die(message, code = 1) {
  process.stderr.write(`${message}\n`, () => process.exit(code));
}

async function readInput() {
  const timer = setTimeout(() => die("The worker didn't send the run's token."), STDIN_WAIT_MS);
  let text = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) text += chunk;
  clearTimeout(timer);
  const input = JSON.parse(text);
  if (!input.token) throw new Error("The worker sent no run token.");
  return input;
}

/** Listen on the loopback and pass on to the relay. Resolves with the port. */
function listen() {
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    const relay = net.connect({ path: relaySocket, allowHalfOpen: true });
    client.pipe(relay);
    relay.pipe(client);
    for (const [one, other] of [[client, relay], [relay, client]]) {
      one.on("error", () => other.destroy());
      one.on("close", () => other.destroy());
    }
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

const CA_BUNDLES = [
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/ca-bundle.pem",
  "/etc/ssl/cert.pem",
];

function environment(input, manifest, port) {
  const env = {};
  // The image's own variables. ApexBuild's image has settings of the server in
  // it, and an image could otherwise set the runner's.
  for (const [name, value] of Object.entries(process.env)) if (!name.startsWith("APEX_")) env[name] = value;
  env.PATH ??= "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  // Outside the session's volume: they go with the container.
  env.HOME = `${root}/root`;
  env.TMPDIR = env.TMP = env.TEMP = `${root}/tmp`;
  env.USER = env.LOGNAME = "root";
  const bundle = `${home}/ca-certificates.crt`;
  if (!CA_BUNDLES.some((file) => existsSync(file)) && existsSync(bundle)) {
    for (const name of ["SSL_CERT_FILE", "GIT_SSL_CAINFO", "CURL_CA_BUNDLE"]) env[name] ??= bundle;
  }
  Object.assign(env, input.env);
  for (const [name, value] of Object.entries(manifest.env)) env[name] = `${home}/${value}`;
  if (input.extraCa) {
    env.NODE_EXTRA_CA_CERTS = `${root}/tmp/apex-extra-ca.pem`;
    writeFileSync(env.NODE_EXTRA_CA_CERTS, input.extraCa);
  }
  if (env.HTTP_PROXY || env.HTTPS_PROXY) {
    env.NO_PROXY = [env.NO_PROXY, "127.0.0.1", "localhost"].filter(Boolean).join(",");
  }
  if (port) env.APEX_BACKEND_URL = `http://127.0.0.1:${port}`;
  env.APEX_AGENT_WORKDIR = workdir;
  env.APEX_REPOSITORY_COPIES = copies;
  env.APEX_PREPARED_WORKSPACE = prepared;
  env.APEX_RUN_TOKEN_STDIN = "1";
  return env;
}

async function main() {
  const started = Date.now();
  const input = await readInput();
  const manifest = JSON.parse(readFileSync(`${home}/manifest.json`, "utf8"));
  const port = input.relay ? await listen() : undefined;
  const env = environment(input, manifest, port);
  for (const dir of [env.HOME, workdir]) mkdirSync(dir, { recursive: true });
  mkdirSync(env.TMPDIR, { recursive: true, mode: 0o1777 });

  // The provider waits for this line, and leaves it out of the run's output.
  process.stdout.write("APEX-READY\n");
  const runner = spawn(process.execPath, [`${home}/${manifest.runner}`], {
    cwd: workdir,
    env,
    stdio: ["pipe", "inherit", "inherit"],
  });
  runner.on("error", (error) => die(`Failed to start the runner: ${error.message}`, 127));
  // Not `close`: something the agent left behind may keep the output open.
  // Ending this process ends the container, and everything in it.
  runner.on("exit", (code, signal) => {
    if (signal) die(`The runner was killed (${signal}).`, 128 + (constants.signals[signal] ?? 9));
    else process.exit(code ?? 1);
  });
  runner.stdin.on("error", () => {});
  runner.stdin.end(input.token);

  const deadline = started + input.timeoutMs + GRACE_MS;
  // In steps: a timer can't wait longer than 24 days, and stops with a machine that sleeps.
  setInterval(() => {
    if (Date.now() >= deadline) die("The sandbox exceeded its time limit.", 124);
  }, Math.min(5_000, Math.max(50, input.timeoutMs)));
}

main().catch((error) => die(error.message));
