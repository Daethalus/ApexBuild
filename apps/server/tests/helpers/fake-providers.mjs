// The providers' usage endpoints on this computer, and a runner that can reach
// nothing else. Claude Code is sent here by a proxy setting and trusts a
// certificate made for the test; the runner's own `fetch` is redirected by a
// wrapper around its entry script.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const RUNNER = path.join(import.meta.dirname, "../../../../packages/runner/src/index.ts");

/** Sends requests to other hosts to `base`, as `/<host>/<path>`. */
const redirect = (base) => `{
  const real = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "127.0.0.1") return real(input, init);
    const { cache, ...rest } = init ?? {};
    return real(${JSON.stringify(base)} + "/" + url.host + url.pathname, rest);
  };
}`;

/**
 * `answers[host + path]` is a function `(request) => [status, body]`, or
 * nothing for a request that is never answered. Everything else is a 404.
 */
export async function fakeProviders(answers, { runner = RUNNER } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "apex-fake-providers-"));
  const cert = path.join(dir, "cert.pem");
  const key = path.join(dir, "key.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=apexbuild-test",
    "-addext", "subjectAltName=DNS:api.anthropic.com,DNS:platform.claude.com",
  ], { stdio: "ignore" });

  /** Every request: `METHOD host/path`, and what it was signed in with. */
  const requests = [];
  const handle = (req, res, at) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const { pathname } = new URL(at, "http://fake");
      const name = pathname.slice(1);
      requests.push({ name: `${req.method} ${name}`, auth: req.headers.authorization, account: req.headers["chatgpt-account-id"] });
      const answer = Object.hasOwn(answers, name) ? answers[name] : () => [404, {}];
      if (!answer) return;
      const [status, body] = answer({ auth: req.headers.authorization, body: Buffer.concat(chunks).toString() });
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  };
  const tls = createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) =>
    handle(req, res, `/${req.headers.host}${req.url}`)
  );
  const http = createServer((req, res) => handle(req, res, req.url));
  const sockets = new Set();
  http.on("connect", (_req, socket) => {
    const up = connect(tls.address().port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 OK\r\n\r\n");
      up.pipe(socket).pipe(up);
    });
    for (const one of [up, socket]) {
      sockets.add(one);
      one.on("error", () => {});
      one.on("close", () => (up.destroy(), socket.destroy()));
    }
  });
  for (const server of [tls, http]) await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${http.address().port}`;

  const started = path.join(dir, "started");
  const entry = path.join(dir, "runner.mjs");
  writeFileSync(started, "");
  writeFileSync(
    entry,
    `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(started)}, process.argv.slice(2).join(" ") + "\\n");
${redirect(url)}
await import(${JSON.stringify(runner)});
`
  );
  return {
    requests,
    answers,
    /** What a server needs in its environment to use all this. */
    env: { APEX_RUNNER_ENTRY: entry, HTTPS_PROXY: url, HTTP_PROXY: url, NODE_EXTRA_CA_CERTS: cert },
    /** Redirects this process's `fetch` as well. */
    redirectHere: () => (0, eval)(redirect(url)),
    /** The jobs started so far. */
    started: () => readFileSync(started, "utf8").split("\n").filter(Boolean),
    close() {
      for (const server of [tls, http]) (server.close(), server.closeAllConnections());
      for (const socket of sockets) socket.destroy();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
