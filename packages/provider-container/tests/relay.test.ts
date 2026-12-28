import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { type AddressInfo, connect } from "node:net";
import { test, type TestContext } from "node:test";

import { createRelayServer, runnerPath } from "../src/relay-server.ts";
import { until } from "./helpers.ts";

async function relayTo(t: TestContext, handler: http.RequestListener) {
  const listen = async (server: http.Server) => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => (server.close(), server.closeAllConnections()));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const backend = http.createServer(handler);
  const url = await listen(backend);
  const logs: string[] = [];
  return { url: await listen(createRelayServer({ target: { url }, word: "word", log: (...args) => logs.push(args.join(" ")) })), backend, logs };
}

test("only the runner API", () => {
  assert.equal(runnerPath("/api/runner/runs/r1/events?x=1"), "/api/runner/runs/r1/events?x=1");
  for (const target of ["/api/runner/runs/r1/files?name=../x%2Fy", "/api/runner/runs/a.b/tools/x", "/api/runner/runs/r1/tools/a%2Fb"]) assert.equal(runnerPath(target), target);
  for (const target of [
    "/", "/api/workers", "/api/runner", "/api/runnerx/y", "/api/runner/../workers", "/api/runner/%2e%2e/workers", "/api/runner/..%2fworkers",
    "/api/runner/x/..%5c..%5cworkers", "/api/runner\\..\\workers", "//evil/api/workers", "*", "/api/runner/%zz",
    "http://evil/api/runner/runs/r1", "/api/runner//x", "/api/runner/%5c..", "/api/runner/a/..", "/api/runner/%252e%252e/x", "/api/runner/%0d%0ax", "/API/runner/x",
    "/api/runner/x%2f..%2f..%2fworkers", "/api/runner/x/%2e",
  ]) {
    assert.equal(runnerPath(target), null, target);
  }
});

test("method, headers, status and a large body pass through", async (t) => {
  let seen: { method?: string; auth?: string; bytes: number; host?: string } | undefined;
  const { url, backend } = await relayTo(t, async (request, response) => {
    let bytes = 0;
    for await (const chunk of request) bytes += (chunk as Buffer).length;
    seen = { method: request.method, auth: request.headers.authorization, bytes, host: request.headers.host };
    response.writeHead(201, { "X-Apex": "1", "Set-Cookie": ["a=1", "b=2"] }).end(Buffer.alloc(3_000_000, 7));
  });
  const response = await fetch(`${url}/api/runner/files`, { method: "PUT", body: Buffer.alloc(5_000_000), headers: { Authorization: "Bearer x" } });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("x-apex"), "1");
  assert.deepEqual(response.headers.getSetCookie(), ["a=1", "b=2"]);
  assert.equal((await response.arrayBuffer()).byteLength, 3_000_000);
  assert.deepEqual(seen, { method: "PUT", auth: "Bearer x", bytes: 5_000_000, host: `127.0.0.1:${(backend.address() as AddressInfo).port}` });
  assert.equal((await fetch(`${url}/api/workers`)).status, 403);
  assert.equal((await fetch(`${url}/api/runner/x`, { method: "DELETE" })).status, 201);
});

test("events arrive as they are sent, and closing goes both ways", async (t) => {
  let answer: http.ServerResponse | undefined;
  let gone = false;
  const { url } = await relayTo(t, (request, response) => {
    answer = response;
    gone = false;
    response.on("close", () => (gone = true));
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.flushHeaders();
    void request;
  });
  const abort = new AbortController();
  const reader = (await fetch(`${url}/api/runner/commands`, { signal: abort.signal })).body!.getReader();
  answer!.write("data: one\n\n");
  assert.equal(new TextDecoder().decode((await reader.read()).value), "data: one\n\n");
  answer!.write("data: two\n\n");
  assert.equal(new TextDecoder().decode((await reader.read()).value), "data: two\n\n");
  abort.abort();
  await until("the server sees the runner go", () => gone);

  const second = (await fetch(`${url}/api/runner/commands`)).body!.getReader();
  answer!.write("data: x\n\n");
  await second.read();
  answer!.destroy();
  await assert.rejects(second.read(), "a cut stream isn't an ended one");
});

test("an upload's pieces aren't collected, and one given up reaches the server", async (t) => {
  let bytes = 0;
  let cut = false;
  const { url } = await relayTo(t, (request) => {
    request.on("data", (chunk: Buffer) => (bytes += chunk.length));
    request.on("close", () => (cut = !request.complete));
  });
  const upload = http.request(`${url}/api/runner/files`, { method: "POST" });
  upload.on("error", () => {});
  upload.write("first");
  await until("the first piece", () => bytes === 5);
  upload.destroy();
  await until("the end", () => cut);
});

/** What a hostile agent writes to the relay by hand, and all that comes back until the connection ends. */
function raw(url: string, text: string, ms = 5_000): Promise<string> {
  return new Promise((resolve) => {
    let answer = "";
    const socket = connect(Number(new URL(url).port), "127.0.0.1", () => socket.write(text));
    socket.setTimeout(ms, () => socket.destroy());
    socket.on("data", (chunk) => (answer += chunk)).on("error", () => {}).on("close", () => resolve(answer));
  });
}

test("no second request inside of one, whatever its headers say", async (t) => {
  const seen: string[] = [];
  const { url } = await relayTo(t, (request, response) => {
    seen.push(`${request.method} ${request.url} ${request.headers["x-forwarded-host"]} ${request.headers["x-forwarded-for"]}`);
    request.resume().on("end", () => response.end("ok"));
  });
  const inner = "GET /api/workers HTTP/1.1\r\nHost: x\r\n\r\n";
  const chunked = `${inner.length.toString(16)}\r\n${inner}\r\n0\r\n\r\n`;
  const start = "DELETE /api/runner/x HTTP/1.1\r\nHost: a\r\nX-Forwarded-Host: evil\r\nX-Forwarded-For: 1.1.1.1\r\n";
  for (const text of [
    `${start}Transfer-Encoding: chunked\r\nConnection: transfer-encoding\r\n\r\n${chunked}`,
    `${start}Content-Length: ${inner.length}\r\nConnection: content-length, keep-alive\r\n\r\n${inner}`,
    `${start}Content-Length: ${inner.length}\r\nTransfer-Encoding: chunked\r\n\r\n${chunked}`,
    `${start}Transfer-Encoding: xchunked\r\n\r\n${inner}`,
  ]) await raw(url, text, 500);
  // The connection to the server is shared: whatever is left on it comes out now.
  for (let i = 0; i < 3; i++) await (await fetch(`${url}/api/runner/after`)).text();
  assert.ok(seen.length >= 5);
  for (const line of seen) assert.match(line, /^(DELETE \/api\/runner\/x|GET \/api\/runner\/after) undefined undefined$/);
});

test("one run can't take the connections of the others", async (t) => {
  const waiting: http.ServerResponse[] = [];
  const { url } = await relayTo(t, (request, response) => {
    if (request.headers.authorization === "Bearer greedy") waiting.push(response);
    else response.end("ok");
  });
  const open: http.ClientRequest[] = [];
  let refused = 0;
  for (let i = 0; i < 300; i++) {
    const request = http.get(`${url}/api/runner/x`, { agent: false, headers: { Authorization: "Bearer greedy" } }, (response) => {
      if (response.statusCode === 503) refused++;
      response.resume();
    });
    request.on("error", () => {});
    open.push(request);
  }
  await until("the refusals", () => waiting.length === 256 && refused === 44);
  // Connections that say nothing: the oldest make room.
  const silent = Array.from({ length: 700 }, () => connect(Number(new URL(url).port), "127.0.0.1").on("error", () => {}));
  await until("room", () => silent.filter((socket) => socket.closed).length >= 100);
  assert.equal(await (await fetch(`${url}/api/runner/x`, { headers: { Authorization: "Bearer other" } })).text(), "ok");
  assert.equal(waiting.filter((response) => response.destroyed).length, 0, "those with a request stay");
  for (const request of open) request.destroy();
  await until("they are counted out", async () => (await fetch(`${url}/api/runner/x`, { headers: { Authorization: "Bearer greedy" }, signal: AbortSignal.timeout(200) }).then((response) => response.status, () => 0)) !== 503);
  for (const socket of silent) socket.destroy();
});

test("a body that never ends doesn't hold a connection that has its answer", async (t) => {
  const { url } = await relayTo(t, (_request, response) => void response.writeHead(401).end("no"));
  for (const path of ["/api/runner/x", "/api/workers"]) {
    const begun = Date.now();
    assert.match(await raw(url, `POST ${path} HTTP/1.1\r\nHost: a\r\nContent-Length: 1000000\r\n\r\nsome`, 10_000), /^HTTP\/1\.1 40[13]/);
    assert.ok(Date.now() - begun < 5_000);
  }
});

test("a server that is away: 502, said once", async (t) => {
  const { url, backend, logs } = await relayTo(t, () => {});
  backend.close();
  backend.closeAllConnections();
  await once(backend, "close").catch(() => {});
  assert.equal((await fetch(`${url}/api/runner/x`)).status, 502);
  assert.equal((await fetch(`${url}/api/runner/x`)).status, 502);
  assert.equal(logs.length, 1);
});
