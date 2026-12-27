// The Web handler: no key means 401, a key means a working MCP endpoint. With
// OAuth on, the 401 leads to the metadata, and an expired access token gets
// one too. Called directly, the way the server mounts it.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { createMcpHandler, MCP_METADATA_PATH, type McpHandler } from "../src/handler.ts";
import { type FakeApex, startFakeApex, TEST_ACCESS_TOKEN, TEST_KEY } from "./fake-apex.ts";

let fake: FakeApex;
let handler: McpHandler;

const oauth = { resource: "https://apex.example.com/mcp", issuer: "https://apex.example.com" };

before(async () => {
  fake = await startFakeApex();
  handler = createMcpHandler({ baseUrl: fake.url });
});

after(() => fake.close());

const whoami = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "whoami", arguments: {} } };

/** A request as a client's reaches the server, whatever its public URL is. */
const post = (body: unknown, token?: string, init: RequestInit = {}) =>
  new Request("http://127.0.0.1:3000/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token && { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
    ...init,
  });

test("the MCP endpoint needs a bearer key", async () => {
  const response = await handler(post(whoami));
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("www-authenticate"), 'Bearer realm="apex"');
  const body = (await response.json()) as { error: { message: string } };
  assert.match(body.error.message, /Authorization: Bearer/);
});

test("a request with a key gets an MCP handshake and can call a tool", async () => {
  const init = await handler(
    post(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "handler-test", version: "1.0.0" },
        },
      },
      TEST_KEY
    )
  );
  assert.equal(init.status, 200);
  assert.equal(init.headers.get("access-control-allow-origin"), "*");
  assert.equal(init.headers.get("mcp-session-id"), null, "stateless");
  const handshake = (await init.json()) as {
    result: { serverInfo: { name: string; title: string }; protocolVersion: string };
  };
  assert.equal(handshake.result.serverInfo.name, "apex");
  assert.equal(handshake.result.serverInfo.title, "ApexBuild");
  assert.ok(handshake.result.protocolVersion);

  const who = await handler(post(whoami, TEST_KEY));
  assert.equal(who.status, 200);
  const body = (await who.json()) as {
    result: { content: { type: string; text: string }[]; isError?: boolean };
  };
  assert.equal(body.result.isError, undefined);
  assert.match(body.result.content[0].text, /ada@example\.com/);
});

test("requests at the same time each act as their own token", async () => {
  const [good, wrong] = await Promise.all([
    handler(post(whoami, TEST_KEY)),
    handler(post(whoami, "apex_wrong_key_1234567890")),
  ]);
  assert.match(await good.text(), /ada@example\.com/);
  assert.equal(wrong.status, 200);
  assert.match(await wrong.text(), /rejected the API key/);
});

test("only POST carries messages; OPTIONS answers a browser's preflight", async () => {
  const url = "http://127.0.0.1:3000/mcp";
  const headers = { authorization: `Bearer ${TEST_KEY}` };
  for (const method of ["GET", "DELETE"]) {
    const response = await handler(new Request(url, { method, headers }));
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get("allow"), "POST, OPTIONS");
  }
  const preflight = await handler(new Request(url, { method: "OPTIONS" }));
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /authorization/);
});

test("a body that isn't JSON is the client's error", async () => {
  const response = await handler(post(null, TEST_KEY, { body: "{" }));
  assert.equal(response.status, 400);
});

test("without OAuth there is no metadata to discover", async () => {
  const response = await handler(new Request(`http://127.0.0.1:3000${MCP_METADATA_PATH}/mcp`));
  assert.equal(response.status, 404);
});

test("with OAuth on, a 401 leads to the metadata and an access token works until it expires", async () => {
  const signedIn = createMcpHandler({ baseUrl: fake.url, oauth });
  const signIn =
    'resource_metadata="https://apex.example.com/.well-known/oauth-protected-resource/mcp", scope="mcp"';
  const missing = await signedIn(post(whoami));
  assert.equal(missing.status, 401);
  assert.equal(missing.headers.get("www-authenticate"), `Bearer realm="apex", ${signIn}`);
  assert.match(missing.headers.get("access-control-expose-headers") ?? "", /www-authenticate/);

  for (const path of [`${MCP_METADATA_PATH}/mcp`, MCP_METADATA_PATH]) {
    const metadata = await signedIn(new Request(`http://127.0.0.1:3000${path}`));
    assert.equal(metadata.status, 200);
    assert.deepEqual(await metadata.json(), {
      resource: "https://apex.example.com/mcp",
      authorization_servers: ["https://apex.example.com"],
      scopes_supported: ["mcp"],
      bearer_methods_supported: ["header"],
      resource_name: "ApexBuild",
    });
  }

  const accepted = await signedIn(post(whoami, TEST_ACCESS_TOKEN));
  assert.equal(accepted.status, 200);
  assert.match(await accepted.text(), /ada@example\.com/);

  const expired = await signedIn(post(whoami, "apexat_expired"));
  assert.equal(expired.status, 401);
  const header = expired.headers.get("www-authenticate") ?? "";
  assert.match(header, /error="invalid_token"/);
  assert.ok(header.endsWith(signIn));

  assert.equal((await signedIn(post(whoami, TEST_KEY))).status, 200, "API keys work as before");
});

test("when Apex can't be reached, an access token is a 503: a 401 would sign the client out", async () => {
  const lost = createMcpHandler({ baseUrl: "http://127.0.0.1:1", oauth });
  assert.equal((await lost(post(whoami, TEST_ACCESS_TOKEN))).status, 503);
});

test("the base URL may be known only once the server listens", async () => {
  let url = "http://127.0.0.1:1";
  const late = createMcpHandler({
    get baseUrl() {
      return url;
    },
  });
  url = fake.url;
  assert.match(await (await late(post(whoami, TEST_KEY))).text(), /ada@example\.com/);
});

test("a client that hangs up settles the request", { timeout: 5_000 }, async () => {
  const controller = new AbortController();
  // An API that never answers.
  const { createServer } = await import("node:http");
  const silent = createServer(() => controller.abort()).listen(0, "127.0.0.1");
  await new Promise((resolve) => silent.once("listening", resolve));
  const address = silent.address();
  const stuck = createMcpHandler({
    baseUrl: `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`,
  });
  const response = await stuck(post(whoami, TEST_KEY, { signal: controller.signal }));
  assert.equal(response.status, 499);
  silent.closeAllConnections();
  silent.close();
});
