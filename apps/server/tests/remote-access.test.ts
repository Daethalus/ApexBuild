// Other devices on the desktop app's server (docs/architecture.md §5.9): where
// it answers them, pairing, and what a paired device can't do. The "networks"
// are other loopback addresses, so the test needs no network.
import "./helpers/env.ts";

import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { before, test } from "node:test";

import type { PairingCode, RemoteAccess, RemoteNetwork } from "@apex/protocol/remote-access";

// @ts-expect-error: plain JavaScript, without declarations.
import { startTestServer } from "./helpers/server.mjs";
// @ts-expect-error: the same.
import { sql } from "./helpers/sql.mjs";

process.env.APEX_MODE = "local";
process.env.APEX_LAUNCH_TOKEN = "launch";
const remote = await import("../src/server/remote-access.ts");
const { deviceName } = await import("../src/server/devices.ts");

const { baseUrl } = await startTestServer({ empty: true });
const port = Number(new URL(baseUrl).port);

const PHONE = "Mozilla/5.0 (Linux; Android 16; Pixel 8 Build/BP1A.250505.005; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/161.0.0.0 Mobile Safari/537.36";

type Options = { cookie?: string; key?: string; method?: string; body?: unknown; headers?: Record<string, string>; status?: number };

/** With any `Host` and address, which `fetch` doesn't allow. */
function call(origin: string, path: string, { cookie, key, method = "GET", body, headers = {}, status = 200 }: Options = {}) {
  return new Promise<{ data: any; cookie: string | undefined }>((resolve, reject) => {
    const sent = httpRequest(
      origin + path,
      {
        method,
        agent: false,
        headers: {
          "Content-Type": "application/json",
          "User-Agent": PHONE,
          ...(cookie && { Cookie: cookie }),
          ...(key && { Authorization: `Bearer ${key}` }),
          ...headers,
        },
      },
      (response) => {
        let text = "";
        response.on("data", (chunk) => (text += chunk));
        response.on("end", () => {
          try {
            assert.equal(response.statusCode, status, `${method} ${origin}${path}: ${text}`);
            const json = response.headers["content-type"]?.includes("json");
            resolve({ data: text && json ? JSON.parse(text) : text, cookie: response.headers["set-cookie"]?.[0]?.split(";")[0] });
          } catch (error) {
            reject(error);
          }
        });
      }
    );
    sent.on("error", reject);
    sent.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

let owner: string;
const computer = (path: string, options: Options = {}) => call(baseUrl, path, { cookie: owner, ...options });
const change = async (body: unknown, status = 200): Promise<RemoteAccess> =>
  (await computer("/api/remote-access", { method: "PATCH", body, status })).data;
const state = async (): Promise<RemoteAccess> => (await computer("/api/remote-access")).data;
const newCode = async (): Promise<PairingCode> =>
  (await computer("/api/remote-access/pairing", { method: "POST", status: 201 })).data;
const pair = (origin: string, code: string, status = 200, headers = {}) =>
  call(origin, "/api/auth/pair", { method: "POST", body: { code }, status, headers });
const refused = (origin: string) => assert.rejects(call(origin, "/api/auth/options"), /ECONNREFUSED/);

const networks = new Map<string, RemoteNetwork>([["127.0.0.2", "lan"], ["127.0.0.3", "tailscale"]]);
remote.setAddresses(() => new Map(networks));
const LAN = `http://127.0.0.2:${port}`;
const TAILNET = `http://127.0.0.3:${port}`;

before(async () => {
  owner = (await call(baseUrl, "/api/auth/local?token=launch", { status: 302 })).cookie!;
});

test("which of the computer's addresses count, and as what", () => {
  const { networkOf } = remote;
  for (const [name, address] of [["eth0", "192.168.1.20"], ["en0", "10.0.0.5"], ["Wi-Fi", "172.16.4.4"], ["wlan0", "172.31.0.9"], ["bridge0", "192.168.2.1"], ["vEthernet (External)", "192.168.1.9"]]) {
    assert.equal(networkOf(name, address), "lan", `${name} ${address}`);
  }
  for (const name of ["tailscale0", "utun4", "Tailscale"]) assert.equal(networkOf(name, "100.101.102.103"), "tailscale", name);
  assert.equal(networkOf("tailscale0", "100.127.255.254"), "tailscale");
  for (const [name, address] of [
    ["lo", "127.0.0.1"],
    // Reachable for everybody.
    ["eth0", "203.0.113.9"],
    ["eth0", "100.63.0.1"],
    ["eth0", "100.128.0.1"],
    ["eth0", "172.32.0.1"],
    ["eth0", "192.169.0.1"],
    // No network yet.
    ["eth0", "169.254.7.7"],
    // Where agents' containers and virtual machines are.
    ["docker0", "172.17.0.1"],
    ["br-3f2a", "172.18.0.1"],
    ["podman0", "10.88.0.1"],
    ["virbr0", "192.168.122.1"],
    ["bridge100", "192.168.64.1"],
    ["vEthernet (WSL (Hyper-V firewall))", "172.20.0.1"],
    // A phone company's.
    ["wwan0", "100.72.1.1"],
  ]) {
    assert.equal(networkOf(name, address), null, `${name} ${address}`);
  }
});

test("what a device is called", () => {
  const chrome = (system: string, more = "") => `Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) ${more}Chrome/161.0.0.0 Safari/537.36`;
  assert.equal(deviceName(PHONE), "Pixel 8");
  assert.equal(deviceName(chrome("Linux; Android 10; K")), "Chrome on Android");
  assert.equal(deviceName(chrome("Linux; Android 10; K; wv", "Version/4.0 ")), "Chrome on Android");
  assert.equal(deviceName(`${chrome("Windows NT 10.0; Win64; x64")} Edg/161.0.0.0`), "Edge on Windows");
  assert.equal(deviceName(`${chrome("Macintosh; Intel Mac OS X 10_15_7", "ApexBuild/0.1.0 ")} Electron/45.8.2`), "ApexBuild on macOS");
  assert.equal(deviceName("Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1"), "Safari on iPhone");
  assert.equal(deviceName("Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0"), "Firefox on Linux");
  assert.equal(deviceName("curl/8.5.0"), "Unknown device");
  assert.equal(deviceName(null), "Unknown device");
});

test("it is off at first, and there is no code to be had", async () => {
  const { settings, pairing, devices } = await state();
  assert.deepEqual({ settings, pairing, devices }, { settings: { enabled: false, tailscale: true, lan: false }, pairing: null, devices: [] });
  await computer("/api/remote-access/pairing", { method: "POST", status: 409 });
  await pair(baseUrl, "12345678", 403);
  for (const odd of [{ enabled: "yes" }, { lan: 1 }, { host: "0.0.0.0" }, null, []]) await change(odd, 400);
  // `tailscale serve` was started before it was allowed.
  await call(baseUrl, "/api/auth/options", { headers: { Host: "laptop.tail1234.ts.net" }, status: 403 });
});

/** macOS has no other loopback addresses without setting them up. */
const listening = { skip: process.platform === "darwin" };
let phone: string;

test("it answers in the chosen networks, from when to when they are chosen", listening, async () => {
  await refused(LAN);
  await refused(TAILNET);
  let { addresses } = await change({ enabled: true });
  assert.deepEqual(addresses, [
    { network: "tailscale", url: TAILNET, open: true, error: null },
    { network: "lan", url: LAN, open: false, error: null },
  ]);
  await refused(LAN);
  assert.deepEqual((await call(TAILNET, "/api/auth/options")).data, { mode: "local", canRegister: false, providers: [], pairing: true });
  // The app's own window is not a device.
  assert.equal((await call(baseUrl, "/api/auth/options")).data.pairing, undefined);

  ({ addresses } = await change({ tailscale: false, lan: true }));
  assert.deepEqual(addresses.map(({ open }) => open), [false, true]);
  await refused(TAILNET);
  await call(LAN, "/api/health");
  await change({ enabled: false });
  await refused(LAN);
  // What was chosen is remembered.
  assert.deepEqual((await change({ enabled: true })).settings, { enabled: true, tailscale: false, lan: true });
  await change({ tailscale: true });
});

test("it follows the computer into another network, and says what is in the way", listening, async () => {
  networks.delete("127.0.0.2");
  assert.deepEqual((await state()).addresses.map(({ url }) => url), [TAILNET]);
  await refused(LAN);
  const other = (await import("node:http")).createServer().listen(port, "127.0.0.4");
  networks.set("127.0.0.2", "lan").set("127.0.0.4", "lan");
  const taken = () => state().then(({ addresses }) => addresses.find(({ url }) => url.includes("127.0.0.4"))!);
  assert.deepEqual(await taken(), { network: "lan", url: `http://127.0.0.4:${port}`, open: false, error: `Another program uses port ${port} there.` });
  await call(LAN, "/api/health");
  await new Promise((resolve) => other.close(resolve));
  assert.equal((await taken()).open, true);
  networks.delete("127.0.0.4");
});

test("a device sees nothing until it is paired, with a code that counts once", listening, async () => {
  await call(LAN, "/api/overview", { status: 401 });
  await call(LAN, "/api/auth/me", { status: 401 });
  await call(LAN, "/mcp", { method: "POST", body: {}, status: 401 });

  await pair(LAN, "123", 400);
  const { code } = await newCode();
  assert.match(code, /^\d{8}$/);
  assert.ok((await state()).pairing);
  // A page of another site can't try codes, or use up the guesses.
  for (let i = 0; i < 6; i++) await pair(LAN, "00000000", 403, { "Sec-Fetch-Site": "cross-site" });
  const answer = await pair(LAN, `${code.slice(0, 4)} ${code.slice(4)}`);
  phone = answer.cookie!;
  assert.equal(answer.data.user.serverAdmin, true);
  assert.equal((await call(LAN, "/api/auth/me", { cookie: phone })).data.user.viaDevice, true);
  assert.equal((await computer("/api/auth/me")).data.user.viaDevice, undefined);
  await call(LAN, "/api/overview", { cookie: phone });

  await pair(LAN, code, 403);
  const { devices, pairing } = await state();
  assert.equal(pairing, null);
  assert.deepEqual(devices.map(({ name }) => name), ["Pixel 8"]);
  // It stays paired for longer than a browser stays signed in.
  assert.ok(Date.parse(devices[0].expiresAt) > Date.now() + 360 * 24 * 60 * 60 * 1000);
});

test("what goes over the network is compressed, what stays in the computer isn't", listening, async () => {
  const encoding = async (origin: string) =>
    (await fetch(`${origin}/api/auth/options`, { headers: { "Accept-Encoding": "gzip" } })).headers.get("content-encoding");
  assert.equal(await encoding(LAN), "gzip");
  assert.equal(await encoding(baseUrl), null);
});

test("a code ends: after five wrong ones, with a new one, when it is cancelled, and with time", listening, async () => {
  const wrong = (code: string) => String((Number(code) + 1) % 1e8).padStart(8, "0");
  const first = await newCode();
  for (let i = 0; i < 4; i++) await pair(LAN, wrong(first.code), 403);
  assert.ok((await state()).pairing);
  await pair(LAN, wrong(first.code), 403);
  assert.equal((await state()).pairing, null);
  await pair(LAN, first.code, 403);

  const second = await newCode();
  const third = await newCode();
  if (second.code !== third.code) await pair(LAN, second.code, 403);
  await computer("/api/remote-access/pairing", { method: "DELETE", status: 204 });
  await pair(LAN, third.code, 403);

  const last = await newCode();
  const { now } = Date;
  Date.now = () => now() + 5 * 60_000 + 1;
  try {
    await pair(LAN, last.code, 403);
    assert.equal((await state()).pairing, null);
  } finally {
    Date.now = now;
  }
  assert.equal((await state()).devices.length, 1);
});

test("two devices can't use one code", listening, async () => {
  const { code } = await newCode();
  const attempts = await Promise.allSettled([pair(LAN, code), pair(TAILNET, code)]);
  assert.deepEqual(attempts.map(({ status }) => status).sort(), ["fulfilled", "rejected"]);
  const { devices } = await state();
  assert.equal(devices.length, 2);
  await computer(`/api/remote-access/devices/${devices[0].id}`, { method: "DELETE", status: 204 });
});

test("the automatic sign-in and the runs' own APIs aren't there for devices", listening, async () => {
  const { workerToken } = await import("../src/server/worker-token.ts");
  for (const origin of [LAN, TAILNET]) {
    await call(origin, "/api/auth/local?token=launch", { status: 404 });
    await call(origin, "/api/worker/heartbeat", { method: "POST", key: workerToken(), body: {}, status: 404 });
    await call(origin, "/api/runner/runs/x", { key: workerToken(), status: 404 });
  }
});

test("there are no passwords, for the computer neither", listening, async () => {
  const login = { method: "POST", body: { email: "owner@apexbuild.local", password: "correct horse battery" }, status: 403 };
  assert.match((await call(LAN, "/api/auth/login", login)).data.error, /no passwords/);
  await call(baseUrl, "/api/auth/login", login);
  const password = { method: "POST", body: { newPassword: "correct horse battery" }, status: 403 };
  await call(LAN, "/api/auth/password", { ...password, cookie: phone });
  await computer("/api/auth/password", password);
  process.env.GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_SECRET = "x";
  try {
    await call(LAN, "/api/auth/oauth/github", { status: 503 });
    assert.deepEqual((await call(LAN, "/api/auth/options")).data.providers, []);
  } finally {
    delete process.env.GITHUB_CLIENT_ID;
    delete process.env.GITHUB_CLIENT_SECRET;
  }
});

test("a paired device can't get itself more, or anything that outlasts it", listening, async () => {
  const device = (path: string, options: Options = {}) => call(LAN, path, { cookie: phone, ...options });
  await device("/api/remote-access", { status: 403 });
  await device("/api/remote-access", { method: "PATCH", body: { lan: true }, status: 403 });
  await device("/api/remote-access/pairing", { method: "POST", status: 403 });
  await device("/api/remote-access/pairing", { method: "DELETE", status: 403 });
  const [{ id }] = (await state()).devices;
  await device(`/api/remote-access/devices/${id}`, { method: "DELETE", status: 403 });
  await device("/api/api-keys", { method: "POST", body: { name: "Stays" }, status: 403 });
  await device("/api/oauth/authorize", { method: "POST", body: { decision: "allow" }, status: 403 });
  await device("/api/github-app", { method: "POST", body: {}, status: 403 });
  // It is the session that counts, not the way it came.
  await call(baseUrl, "/api/remote-access", { cookie: phone, status: 403 });

  const settings = { method: "PATCH", body: { fullAccess: true } };
  await device("/api/workers/local/settings", { ...settings, status: 403 });
  assert.equal((await computer("/api/workers/local/settings", settings)).data.settings.fullAccess, true);
  // Everything else it can change, and it can turn that off.
  assert.equal((await device("/api/workers/local/settings", { method: "PATCH", body: { slots: 3 } })).data.settings.fullAccess, true);
  assert.equal((await device("/api/workers/local/settings", { method: "PATCH", body: { fullAccess: false } })).data.settings.fullAccess, false);
  await device("/api/workspaces", { method: "POST", body: { name: "From the phone" }, status: 201 });
});

test("an API key of the computer works from other devices, also for MCP", listening, async () => {
  const { token } = (await computer("/api/api-keys", { method: "POST", body: { name: "Laptop" }, status: 201 })).data;
  await call(TAILNET, "/api/overview", { key: token });
  await call(TAILNET, "/api/remote-access", { key: token, status: 401 });
  const { data } = await call(TAILNET, "/mcp", {
    method: "POST",
    key: token,
    headers: { Accept: "application/json, text/event-stream" },
    body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
  });
  assert.match(JSON.stringify(data), /serverInfo/);
});

test("through `tailscale serve` it is another device, whatever name it asks for", listening, async () => {
  const served = { Host: "laptop.tail1234.ts.net", "X-Forwarded-For": "100.101.102.103", "X-Forwarded-Host": "laptop.tail1234.ts.net" };
  assert.equal((await call(baseUrl, "/api/auth/options", { headers: served })).data.pairing, true);
  await call(baseUrl, "/api/auth/local?token=launch", { headers: served, status: 404 });
  await call(baseUrl, "/api/auth/local?token=launch", { headers: { ...served, Host: `127.0.0.1:${port}` }, status: 404 });
  await call(baseUrl, "/api/overview", { headers: served, cookie: phone });
  for (const Host of ["evil.example", "ts.net", "x.ts.net.evil.example", "a.b.c.ts.net"]) {
    await call(baseUrl, "/api/auth/options", { headers: { Host }, status: 403 });
  }
  await change({ tailscale: false });
  await call(baseUrl, "/api/auth/options", { headers: served, status: 403 });
  await change({ tailscale: true });
  // Another proxy that asks for a loopback name is turned off with the rest.
  const proxied = { ...served, Host: `127.0.0.1:${port}` };
  await call(baseUrl, "/api/overview", { headers: proxied, cookie: phone });
  await change({ enabled: false });
  await call(baseUrl, "/api/overview", { headers: proxied, cookie: phone, status: 403 });
  await change({ enabled: true });
});

test("a removed device is out at once, with the stream it has open", listening, async () => {
  const { workspace } = (await computer("/api/workspaces", { method: "POST", body: { name: "Watched" }, status: 201 })).data;
  const { session } = (await computer("/api/sessions", { method: "POST", body: { workspace: workspace.slug, title: "S" }, status: 201 })).data;
  const watch = (origin: string, cookie: string) =>
    new Promise<{ ended: Promise<void>; isOpen: () => boolean }>((resolve, reject) => {
      const sent = httpRequest(`${origin}/api/sessions/${session.id}/events`, { agent: false, headers: { Cookie: cookie } }, (response) => {
        assert.equal(response.statusCode, 200);
        let open = true;
        response.resume();
        response.on("error", () => {});
        const ended = new Promise<void>((done) => response.once("close", () => ((open = false), done())));
        resolve({ ended, isOpen: () => open });
      });
      sent.on("error", reject);
      sent.end();
    });
  const onPhone = await watch(LAN, phone);
  const atComputer = await watch(baseUrl, owner);
  const [{ id }] = (await state()).devices;
  await computer("/api/remote-access/devices/nope", { method: "DELETE", status: 404 });
  // An ordinary session is no device.
  const [{ id: own }] = await sql`select id from auth_sessions where device is null`;
  await computer(`/api/remote-access/devices/${own}`, { method: "DELETE", status: 404 });
  assert.ok(onPhone.isOpen());

  await computer(`/api/remote-access/devices/${id}`, { method: "DELETE", status: 204 });
  await onPhone.ended;
  assert.ok(atComputer.isOpen());
  await call(LAN, "/api/overview", { cookie: phone, status: 401 });
  assert.deepEqual((await state()).devices, []);

  // Turning it all off ends connections too, but keeps the devices.
  const again = (await pair(LAN, (await newCode()).code)).cookie!;
  const stream = await watch(LAN, again);
  await change({ enabled: false });
  await stream.ended;
  await refused(LAN);
  await change({ enabled: true });
  await call(LAN, "/api/overview", { cookie: again });
});

test("a device can sign itself out", listening, async () => {
  const cookie = (await pair(LAN, (await newCode()).code)).cookie!;
  const before = (await state()).devices.length;
  await call(LAN, "/api/auth/logout", { method: "POST", cookie, status: 204 });
  assert.equal((await state()).devices.length, before - 1);
});

test("a server for a team has none of this", async () => {
  process.env.APEX_MODE = "server";
  try {
    await computer("/api/remote-access", { status: 404 });
    await computer("/api/remote-access/pairing", { method: "POST", status: 404 });
    await pair(baseUrl, "12345678", 404);
    assert.equal((await call(baseUrl, "/api/auth/options")).data.pairing, undefined);
  } finally {
    process.env.APEX_MODE = "local";
  }
});
