import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";

import { createRelayServer, runnerPath } from "../src/relay.ts";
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
  return { url: await listen(createRelayServer(url, "word", (...args) => logs.push(args.join(" ")))), backend, logs };
}

test("only the runner API", () => {
  assert.equal(runnerPath("/api/runner/runs/r1/events?x=1"), "/api/runner/runs/r1/events?x=1");
  assert.equal(runnerPath("http://evil/api/runner/runs/r1"), "/api/runner/runs/r1");
  for (const target of [
    "/", "/api/workers", "/api/runner", "/api/runnerx/y", "/api/runner/../workers", "/api/runner/%2e%2e/workers", "/api/runner/..%2fworkers",
    "/api/runner/x/..%5c..%5cworkers", "/api/runner\\..\\workers", "//evil/api/workers", "*", "/api/runner/%zz",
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

test("a server that is away: 502, said once", async (t) => {
  const { url, backend, logs } = await relayTo(t, () => {});
  backend.close();
  backend.closeAllConnections();
  await once(backend, "close").catch(() => {});
  assert.equal((await fetch(`${url}/api/runner/x`)).status, 502);
  assert.equal((await fetch(`${url}/api/runner/x`)).status, 502);
  assert.equal(logs.length, 1);
});
