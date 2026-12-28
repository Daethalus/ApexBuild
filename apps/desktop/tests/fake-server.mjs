// Stands in for apps/server until it exists: the start/stop protocol of
// docs/architecture.md §5.2, the local mode of §5.3, and a few test hooks
// under /__test/ and /api/fake/.
//
// Test switches: FAKE_PID_DIR (writes its processes' ids there), FAKE_FAIL_START (the reason),
// FAKE_NEVER_READY, FAKE_IGNORE_SHUTDOWN, FAKE_IGNORE_WEB, FAKE_PROVIDER (origin of a second fake
// server that plays the OAuth provider), FAKE_PAIRING (another computer's desktop app, which takes
// other devices in every network).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";

const env = process.env;
const mode = env.APEX_MODE || "server";
const dataDir = env.APEX_DATA_DIR || "./data";

if (env.FAKE_FAIL_START) {
  if (env.FAKE_FAIL_START === "1") console.error("Error: the fake server was told to fail: database is corrupt");
  else console.error(`ApexBuild couldn't start: ${env.FAKE_FAIL_START}`);
  process.exit(1);
}

mkdirSync(dataDir, { recursive: true });
// The server's database is node:sqlite with FTS5, which must work in Electron's Node.
const { DatabaseSync } = await import("node:sqlite");
const database = new DatabaseSync(path.join(dataDir, "apex.db"));
database.exec("PRAGMA journal_mode = WAL; CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(body)");

// Two stand-ins for runs: one in the server's process group, one that left it.
const sleeper = ["-e", "setInterval(() => {}, 1000)"];
const children = env.FAKE_PID_DIR
  ? [false, true].map((detached) => spawn(process.execPath, sleeper, { stdio: "ignore", detached: detached && process.platform !== "win32" }))
  : [];
if (env.FAKE_PID_DIR) {
  mkdirSync(env.FAKE_PID_DIR, { recursive: true });
  writeFileSync(path.join(env.FAKE_PID_DIR, `${process.pid}.json`), JSON.stringify([process.pid, ...children.map((c) => c.pid)]));
}

const sessions = new Set();
let port = Number(env.APEX_PORT ?? 3000);
let origin = "";

const html = (title, body) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>body{background:#0a0a0a;color:#fafafa;font:16px sans-serif;padding:32px}a{color:#9cf;display:block;margin:8px 0}</style></head><body>${body}</body></html>`;

const home = () => {
  const provider = env.FAKE_PROVIDER ?? "http://127.0.0.1:1";
  return html(
    "ApexBuild (fake)",
    `<h1>ApexBuild fake server</h1><p id="mode">${mode}</p>
     <a id="external" href="https://example.com/docs">external link</a>
     <a id="blank" href="https://example.com/blank" target="_blank">new window</a>
     <a id="file" href="file:///etc/passwd">file link</a>
     <a id="oauth" href="/api/fake/oauth/start">sign in with the fake provider</a>
     <a id="assign" href="${provider}/authorize?redirect_uri=${encodeURIComponent(`${origin}/api/fake/oauth/callback`)}&state=assigned">direct authorize link</a>`,
  );
};

function send(response, status, body, headers = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  response.writeHead(status, {
    "content-type": typeof body === "string" ? "text/html; charset=utf-8" : "application/json",
    "cache-control": "no-store",
    ...headers,
  });
  response.end(text);
}

const cookies = (request) =>
  Object.fromEntries((request.headers.cookie ?? "").split(/;\s*/).filter(Boolean).map((pair) => pair.split("=")));

const server = createServer((request, response) => {
  if (mode === "local" && !env.FAKE_PAIRING && ![`127.0.0.1:${port}`, `localhost:${port}`].includes(request.headers.host)) {
    return send(response, 403, { error: "Bad host" });
  }
  const url = new URL(request.url, origin);
  const signedIn = sessions.has(cookies(request).apex_session);

  if (url.pathname === "/api/auth/local") {
    if (mode !== "local" || !env.APEX_LAUNCH_TOKEN) return send(response, 404, { error: "Not found" });
    if (url.searchParams.get("token") !== env.APEX_LAUNCH_TOKEN) return send(response, 403, { error: "Wrong token" });
    const session = randomBytes(16).toString("hex");
    sessions.add(session);
    console.log(`GET /api/auth/local?token=${env.APEX_LAUNCH_TOKEN} 302`);
    response.writeHead(302, { location: "/", "set-cookie": `apex_session=${session}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400` });
    return response.end();
  }
  if (url.pathname === "/api/auth/options") return send(response, 200, { mode, canRegister: false, providers: [], ...(env.FAKE_PAIRING && { pairing: true }) });
  if (url.pathname === "/api/auth/me") return signedIn ? send(response, 200, { user: { name: "Owner" } }) : send(response, 401, { error: "Signed out" });
  if (url.pathname === "/api/fake/oauth/start") {
    const state = randomBytes(8).toString("hex");
    const target = new URL("/authorize", env.FAKE_PROVIDER ?? "http://127.0.0.1:1");
    target.searchParams.set("redirect_uri", `${origin}/api/fake/oauth/callback`);
    target.searchParams.set("state", state);
    response.writeHead(302, { location: target.href, "set-cookie": `fake_state=${state}; Path=/; HttpOnly; SameSite=Lax` });
    return response.end();
  }
  if (url.pathname === "/api/fake/oauth/callback") {
    const ok = signedIn && url.searchParams.get("state") === cookies(request).fake_state;
    return send(response, 200, html("Callback", `<p id="result">${ok ? "connected" : `refused signedIn=${signedIn}`}</p>`));
  }
  // The provider's two pages: consent, then a second page on its own origin (2FA).
  if (url.pathname === "/authorize" || url.pathname === "/two-factor") {
    const next = url.pathname === "/authorize" ? `/two-factor${url.search}` : `${url.searchParams.get("redirect_uri")}?state=${url.searchParams.get("state")}`;
    return send(response, 200, html("Provider", `<h1>Fake provider</h1><a id="continue" href="${next}">Continue</a>`));
  }
  if (url.pathname === "/__test/info") {
    return send(response, 200, {
      pid: process.pid,
      signedIn,
      electron: process.versions.electron ?? null,
      env: Object.fromEntries(Object.entries(env).filter(([key]) => /^(APEX_|ELECTRON_|PI_|PATH$)/.test(key) && key !== "APEX_LAUNCH_TOKEN")),
      tokenLength: env.APEX_LAUNCH_TOKEN?.length ?? 0,
    });
  }
  if (url.pathname === "/__test/crash") {
    send(response, 200, {});
    return setTimeout(() => {
      console.error("Error: the fake server crashed on purpose");
      process.exit(7);
    }, 50);
  }
  if (url.pathname.startsWith("/api/")) return send(response, 404, { error: "Not found" });
  const index = !env.FAKE_IGNORE_WEB && env.APEX_WEB_DIR && path.join(env.APEX_WEB_DIR, "index.html");
  send(response, 200, index && existsSync(index) ? readFileSync(index, "utf8") : home());
});

let stopping = false;
function stop() {
  if (stopping || env.FAKE_IGNORE_SHUTDOWN) return;
  stopping = true;
  for (const child of children) child.kill("SIGKILL");
  server.close();
  server.closeAllConnections();
  database.close();
  console.log("fake server stopped cleanly");
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
process.on("message", (message) => message?.type === "shutdown" && stop());
// The parent is gone without saying so.
process.on("disconnect", stop);

server.on("error", (error) => {
  console.error(String(error));
  process.exit(1);
});
server.listen(port, env.FAKE_PAIRING ? "0.0.0.0" : mode === "local" ? "127.0.0.1" : env.APEX_HOST || "127.0.0.1", () => {
  port = server.address().port;
  origin = `http://127.0.0.1:${port}`;
  if (env.FAKE_NEVER_READY) return;
  console.log(`APEX_READY ${JSON.stringify({ url: origin })}`);
  process.send?.({ type: "ready", url: origin });
});
