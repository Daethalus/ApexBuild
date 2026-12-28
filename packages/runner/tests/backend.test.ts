// The runner's HTTP client against a local stub of the runner API: how it
// rides out a backend outage, which answers end a run, and the
// protocol header every request carries. No real backend or network.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test, type TestContext } from "node:test";

import type {
  RunnerCommand,
  RunnerEvent,
  RunnerEventBody,
  RunnerEventsResponse,
} from "@apex/protocol/runner";
import {
  API_HEADER,
  API_HEADER_VALUE,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
} from "@apex/protocol/version";

import { Backend, EventReporter, MAX_TOOL_WAIT_MS, toolWaitMs } from "../src/backend.ts";
import { platformTools } from "../src/platform-tools.ts";

const roots: string[] = [];
after(() => Promise.all(roots.map((dir) => rm(dir, { recursive: true, force: true }))));

async function tempDir() {
  const dir = await mkdtemp(path.join(tmpdir(), "apex-runner-backend-"));
  roots.push(dir);
  return dir;
}

/** A response marked as Apex's own (`X-Apex-Api: 1`). */
const apex = { [API_HEADER]: API_HEADER_VALUE };

const eventsOk = (lastSeq = 0) =>
  JSON.stringify({ status: "ok", lastSeq, cancelRequested: false });

function reply(
  res: ServerResponse,
  status: number,
  body = "",
  headers: Record<string, string> = {}
) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(body);
}

type Seen = {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
};

type Handler = (request: Seen, res: ServerResponse) => void | Promise<void>;

/** A fake runner API on 127.0.0.1, recording every request it gets. */
async function startStub(handler: Handler) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const request = {
        method: req.method ?? "",
        path: new URL(req.url ?? "/", "http://stub.invalid").pathname,
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      seen.push(request);
      await handler(request, res);
    })().catch((err) => {
      if (!res.headersSent) res.writeHead(500);
      res.end(String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;
  return {
    url,
    seen,
    backend: (runId = "run-1") => new Backend(url, runId, "run-token"),
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Send these events through the reporter and wait until they are delivered. */
async function reportEvents(
  backend: InstanceType<typeof Backend>,
  events: RunnerEventBody[]
): Promise<{ responses: RunnerEventsResponse[]; closed: boolean }> {
  const responses: RunnerEventsResponse[] = [];
  let closed = false;
  const reporter = new EventReporter(backend, {
    onResponse: (res) => responses.push(res),
    onClosed: () => {
      closed = true;
    },
  });
  try {
    for (const event of events) reporter.send(event);
    await reporter.drain();
  } finally {
    reporter.stop();
  }
  return { responses, closed };
}

test("an unmarked 404 is retried and succeeds when the server then answers 200", async () => {
  let attempts = 0;
  const stub = await startStub((request, res) => {
    if (request.path.endsWith("/events")) {
      attempts++;
      if (attempts === 1) {
        reply(res, 404, "404 page not found");
        return;
      }
      reply(res, 200, eventsOk(1), apex);
      return;
    }
    reply(res, 404, "not found");
  });
  try {
    const { responses, closed } = await reportEvents(stub.backend(), [{ type: "heartbeat" }]);
    assert.equal(attempts, 2);
    assert.equal(closed, false);
    assert.deepEqual(responses, [{ status: "ok", lastSeq: 1, cancelRequested: false }]);
  } finally {
    await stub.close();
  }
});

test("a marked 404 ends the run without retries", async () => {
  let events = 0;
  let tools = 0;
  const stub = await startStub((request, res) => {
    if (request.path.endsWith("/events")) {
      events++;
      reply(res, 404, "the run is gone", apex);
      return;
    }
    if (request.path.includes("/tools/")) {
      tools++;
      reply(res, 404, "the run is gone", apex);
      return;
    }
    reply(res, 404, "not found");
  });
  try {
    const backend = stub.backend();
    assert.equal(await backend.postEvents([{ type: "heartbeat", seq: 1 }] as RunnerEvent[]), null);
    assert.deepEqual(
      await backend.callTool(
        "read_file",
        { callId: "call-1", input: { path: "a.txt" } },
        new AbortController().signal
      ),
      { content: "The run has ended.", isError: true }
    );
    assert.deepEqual([events, tools], [1, 1]);
  } finally {
    await stub.close();
  }
});

test("an unmarked 403 is retried", async () => {
  let attempts = 0;
  const stub = await startStub((request, res) => {
    if (request.path.endsWith("/git/state")) {
      attempts++;
      if (attempts === 1) {
        reply(res, 403, "Forbidden");
        return;
      }
      reply(res, 200, "{}", apex);
      return;
    }
    reply(res, 404, "not found");
  });
  try {
    assert.equal(await stub.backend().reportGitState({ repositories: [] }), true);
    assert.equal(attempts, 2);
  } finally {
    await stub.close();
  }
});

test("the retry window is APEX_RUNNER_OUTAGE_MS, not an immediate give-up", async () => {
  let attempts = 0;
  const stub = await startStub((_request, res) => {
    attempts++;
    reply(res, 503, "backend away");
  });
  const previous = process.env.APEX_RUNNER_OUTAGE_MS;
  // 500 ms: one attempt plus the first 250 ms backoff, then the next (500 ms)
  // would overrun the window, so it stops there rather than at once.
  process.env.APEX_RUNNER_OUTAGE_MS = "500";
  try {
    const started = Date.now();
    assert.equal(await stub.backend().reportGitState({ repositories: [] }), false);
    const elapsed = Date.now() - started;
    assert.equal(attempts, 2);
    assert.ok(elapsed >= 200, `gave up after ${elapsed} ms`);
    assert.ok(elapsed < 2_000, `took ${elapsed} ms`);
  } finally {
    if (previous === undefined) delete process.env.APEX_RUNNER_OUTAGE_MS;
    else process.env.APEX_RUNNER_OUTAGE_MS = previous;
    await stub.close();
  }
});

test("events queued during an outage are delivered in order once the backend answers", async () => {
  const delivered: RunnerEvent[] = [];
  let attempts = 0;
  let firstFailed!: () => void;
  const failed = new Promise<void>((resolve) => (firstFailed = resolve));
  const stub = await startStub((request, res) => {
    if (!request.path.endsWith("/events")) {
      reply(res, 404, "not found");
      return;
    }
    attempts++;
    if (attempts === 1) {
      firstFailed();
      reply(res, 503, "backend away");
      return;
    }
    const batch = (JSON.parse(request.body) as { events: RunnerEvent[] }).events;
    delivered.push(...batch);
    reply(res, 200, eventsOk(batch.at(-1)?.seq ?? 0), apex);
  });
  try {
    const responses: RunnerEventsResponse[] = [];
    const reporter = new EventReporter(stub.backend(), {
      onResponse: (res) => responses.push(res),
      onClosed: () => assert.fail("the run must stay open"),
    });
    try {
      reporter.send({ type: "text-delta", messageId: "m1", delta: "one" });
      await failed;
      reporter.send({ type: "text-delta", messageId: "m1", delta: "two" });
      reporter.send({ type: "text-delta", messageId: "m1", delta: "three" });
      await reporter.drain();
    } finally {
      reporter.stop();
    }
    assert.ok(attempts >= 2);
    assert.deepEqual(
      delivered.map((event) => ("delta" in event ? event.delta : event.type)),
      ["one", "two", "three"]
    );
    assert.deepEqual(
      delivered.map((event) => event.seq),
      [1, 2, 3]
    );
    assert.equal(responses.length, 2);
  } finally {
    await stub.close();
  }
});

test("a marked 426 is fatal and is not retried", async () => {
  let events = 0;
  let states = 0;
  let tools = 0;
  const detail = "This client speaks protocol version 1; this backend accepts 2.";
  const stub = await startStub((request, res) => {
    if (request.path.endsWith("/events")) {
      events++;
      reply(res, 426, JSON.stringify({ error: detail }), apex);
      return;
    }
    if (request.path.endsWith("/git/state")) {
      states++;
      reply(res, 426, JSON.stringify({ error: detail }), apex);
      return;
    }
    if (request.path.includes("/tools/")) {
      tools++;
      reply(res, 426, JSON.stringify({ error: detail }), apex);
      return;
    }
    reply(res, 404, "not found");
  });
  try {
    const backend = stub.backend();
    const tooOld = new RegExp(
      `This runner is too old for the backend\\. ${detail.replace(/[.]/g, "\\.")}`
    );
    await assert.rejects(backend.postEvents([{ type: "heartbeat", seq: 1 }] as RunnerEvent[]), tooOld);
    // A retried call sees the same fatal answer and gives up without retrying.
    assert.equal(await backend.reportGitState({ repositories: [] }), false);
    const result = await backend.callTool(
      "read_file",
      { callId: "call-1", input: {} },
      new AbortController().signal
    );
    assert.equal(result.isError, true);
    assert.match(result.content, /This runner is too old for the backend\./);
    assert.deepEqual([events, states, tools], [1, 1, 1]);
  } finally {
    await stub.close();
  }
});

test("an unmarked 404 on the command stream reconnects instead of ending the run", async () => {
  let attempts = 0;
  const stub = await startStub((request, res) => {
    if (!request.path.endsWith("/commands")) {
      reply(res, 404, "not found");
      return;
    }
    attempts++;
    if (attempts === 1) {
      reply(res, 404, "404 page not found");
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.write('data: {"type":"cancel"}\n\n');
    res.end();
  });
  try {
    const controller = new AbortController();
    const commands: RunnerCommand[] = [];
    await stub.backend().listenForCommands((command) => {
      commands.push(command);
      controller.abort();
    }, controller.signal);
    assert.equal(attempts, 2);
    assert.deepEqual(commands, [{ type: "cancel" }]);
  } finally {
    await stub.close();
  }
});

test("every request carries X-Apex-Protocol: 2", async () => {
  const stub = await startStub(async (request, res) => {
    const pathname = request.path;
    if (pathname.endsWith("/commands")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"type":"cancel"}\n\n');
      res.end();
      return;
    }
    if (request.method === "GET" && pathname.includes("/files/")) {
      reply(res, 200, "hello");
      return;
    }
    if (request.method === "POST" && pathname.endsWith("/files")) {
      reply(
        res,
        200,
        JSON.stringify({
          file: { id: "f1", name: "upload.txt", contentType: "text/plain", size: request.body.length },
        }),
        apex
      );
      return;
    }
    if (pathname.includes("/tools/")) {
      reply(res, 200, JSON.stringify({ content: "ok", isError: false }), apex);
      return;
    }
    if (pathname.endsWith("/events")) {
      reply(res, 200, eventsOk(), apex);
      return;
    }
    reply(res, 200, "{}", apex);
  });
  try {
    const backend = stub.backend();
    const dir = await tempDir();
    await writeFile(path.join(dir, "upload.txt"), "upload");
    const signal = new AbortController().signal;

    await backend.getJob();
    await backend.postEvents([{ type: "heartbeat", seq: 1 }] as RunnerEvent[]);
    await backend.callTool("read_file", { callId: "call-1", input: {} }, signal);
    await backend.reportRuntimeModels({ runtimes: [] }, true);
    await backend.reportGitState({ repositories: [] });
    assert.equal(await backend.downloadFile("file-1", path.join(dir, "download.txt"), signal), 5);
    assert.equal(await readFile(path.join(dir, "download.txt"), "utf8"), "hello");
    const uploaded = await backend.uploadFile(
      { path: path.join(dir, "upload.txt"), name: "upload.txt", size: 6, contentType: "text/plain" },
      signal
    );
    assert.equal(uploaded.ok, true);

    const commands = new AbortController();
    await backend.listenForCommands(() => commands.abort(), commands.signal);

    const paths = stub.seen.map((request) => request.path);
    for (const expected of [
      "/api/runner/runs/run-1",
      "/api/runner/runs/run-1/events",
      "/api/runner/runs/run-1/tools/read_file",
      "/api/runner/runs/run-1/runtimes",
      "/api/runner/runs/run-1/git/state",
      "/api/runner/runs/run-1/files/file-1",
      "/api/runner/runs/run-1/files",
      "/api/runner/runs/run-1/commands",
    ]) {
      assert.ok(paths.includes(expected), `expected a request to ${expected}`);
    }
    for (const request of stub.seen) {
      assert.equal(
        request.headers[PROTOCOL_HEADER],
        String(PROTOCOL_VERSION),
        `${request.method} ${request.path}`
      );
    }
  } finally {
    await stub.close();
  }
});

test("a tool spec's timeoutMs is the attempt's wait, and the backend is told", async () => {
  const bodies: Record<string, unknown>[] = [];
  const stub = await startStub((request, res) => {
    if (request.path.includes("/tools/")) {
      bodies.push(JSON.parse(request.body) as Record<string, unknown>);
      // Slower than nothing, well under any wait: the answer still arrives.
      setTimeout(() => reply(res, 200, JSON.stringify({ content: "ok", isError: false }), apex), 50);
      return;
    }
    reply(res, 404, "not found");
  });
  try {
    const tools = platformTools(
      [
        { name: "list_tasks", description: "List.", inputSchema: { type: "object", properties: {} } },
        {
          name: "executor_execute",
          description: "Run.",
          inputSchema: { type: "object", properties: { code: { type: "string" } } },
          timeoutMs: 95_000,
        },
      ],
      stub.backend()
    );
    const signal = new AbortController().signal;
    assert.deepEqual(await tools[0]!.execute({}, signal), { text: "ok", isError: false });
    assert.deepEqual(await tools[1]!.execute({ code: "return 1" }, signal), { text: "ok", isError: false });
    // The usual 15 s says nothing; a longer wait is sent with the call.
    assert.equal("waitMs" in bodies[0]!, false);
    assert.equal(bodies[1]!.waitMs, 95_000);
    assert.deepEqual(bodies[1]!.input, { code: "return 1" });
  } finally {
    await stub.close();
  }
});

test("toolWaitMs keeps a spec's wait between 15 s and the proxy's limit", () => {
  assert.equal(toolWaitMs(undefined), 15_000);
  assert.equal(toolWaitMs(Number.NaN), 15_000);
  assert.equal(toolWaitMs(1_000), 15_000);
  assert.equal(toolWaitMs(60_000), 60_000);
  assert.equal(toolWaitMs(10 * 60_000), MAX_TOOL_WAIT_MS);
  assert.ok(MAX_TOOL_WAIT_MS < 100_000);
});

// A connection that dies after the headers:
// the request's timeout covers the body too, and it surfaces while reading it.

/** Send the headers and part of the body, then nothing (`stall`) or a reset. */
function cutOff(res: ServerResponse, how: "stall" | "reset") {
  res.writeHead(200, { "content-type": "application/json", ...apex });
  res.write('{"status":', () => {
    if (how === "reset") res.socket?.destroy();
  });
}

/** Every request timeout is `ms` until the test ends, instead of 15 s. */
function shortTimeouts(t: TestContext, ms: number) {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", () => timeout(ms));
}

for (const how of ["stall", "reset"] as const) {
  test(`events whose answer is cut off (${how}) are sent again, and the run stays open`, async (t) => {
    shortTimeouts(t, 200);
    const batches: RunnerEvent[][] = [];
    const stub = await startStub((request, res) => {
      const batch = (JSON.parse(request.body) as { events: RunnerEvent[] }).events;
      batches.push(batch);
      if (batches.length === 1) return cutOff(res, how);
      reply(res, 200, eventsOk(batch.at(-1)?.seq ?? 0), apex);
    });
    try {
      const { responses, closed } = await reportEvents(stub.backend(), [
        { type: "text-delta", messageId: "m1", delta: "one" },
      ]);
      assert.equal(closed, false);
      assert.equal(responses.length, 1);
      // The same event with the same seq: the backend drops the duplicate.
      assert.equal(batches.length, 2);
      assert.deepEqual(batches[1], batches[0]);
    } finally {
      await stub.close();
    }
  });

  test(`a tool result that is cut off (${how}) is asked for again, not returned empty`, async (t) => {
    shortTimeouts(t, 200);
    const callIds: string[] = [];
    const stub = await startStub((request, res) => {
      callIds.push((JSON.parse(request.body) as { callId: string }).callId);
      if (callIds.length === 1) return cutOff(res, how);
      reply(res, 200, JSON.stringify({ content: "the result", isError: false }), apex);
    });
    try {
      const result = await stub
        .backend()
        .callTool("list_tasks", { callId: "call-1", input: {} }, new AbortController().signal);
      assert.deepEqual(result, { content: "the result", isError: false });
      assert.deepEqual(callIds, ["call-1", "call-1"]);
    } finally {
      await stub.close();
    }
  });

  test(`a job whose answer is cut off (${how}) is fetched again`, async (t) => {
    shortTimeouts(t, 200);
    let attempts = 0;
    const stub = await startStub((_request, res) => {
      attempts++;
      if (attempts === 1) return cutOff(res, how);
      reply(res, 200, JSON.stringify({ discovery: { discoveryId: "check-1" } }), apex);
    });
    try {
      assert.deepEqual(await stub.backend().getJob(), { discovery: { discoveryId: "check-1" } });
      assert.equal(attempts, 2);
    } finally {
      await stub.close();
    }
  });
}
