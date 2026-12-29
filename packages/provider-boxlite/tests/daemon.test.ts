// What the daemon does with input that isn't as it should be, and the relay.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Boxes } from "../host/boxes.ts";
import { prepareCgroup } from "../host/cgroup.ts";
import { checkRelay, startRelay } from "../host/relay.ts";
import { type Services, startDaemon } from "../host/server.ts";
import { frame, readFrames, readLines } from "../src/protocol.ts";
import { sendRequest } from "../src/request.ts";
import { FakeBoxlite, never, shareForTests, skip, spec, until, wait, world } from "./harness.ts";

const collect = async <T>(stream: AsyncIterable<T>) => {
  const items: T[] = [];
  for await (const item of stream) items.push(item);
  return items;
};
async function* pieces(data: Buffer, size: number) {
  for (let start = 0; start < data.length; start += size) yield data.subarray(start, start + size);
}

test("frames survive any cutting", async () => {
  const sent = ["{}", "", "x".repeat(70_000), "ü─"];
  const data = Buffer.concat(sent.map(frame));
  for (const size of [1, 3, 4, 5, 4096, data.length]) {
    assert.deepEqual((await collect(readFrames(pieces(data, size)))).map(String), sent);
  }
  assert.equal((await collect(readFrames(pieces(data.subarray(0, -1), 100)))).length, 3);
  await assert.rejects(collect(readFrames(pieces(Buffer.from("GET / HTTP/1.1"), 3))), /too large/);
  assert.deepEqual(await collect(readLines(pieces(Buffer.from("ü\n\n─b"), 1))), ["ü", "─b"]);
});

test("the daemon withstands bad requests", { skip }, async () => {
  const { engine, provider, end } = await world();
  try {
    const made = await provider();
    const [[container, { socketPath }]] = engine.helpers;
    const talk = (data: Buffer) =>
      new Promise<string>((resolve) => {
        let answer = "";
        const socket = connect({ path: socketPath, allowHalfOpen: true }, () => socket.write(data));
        socket.on("data", (chunk) => (answer += chunk)).on("end", () => resolve(answer)).on("error", () => resolve("broken"));
      });
    const answer = await talk(frame('{"type":"run","token":"s3cret'));
    assert.match(answer, /damaged/);
    assert.doesNotMatch(answer, /s3cret/);
    assert.match(await talk(frame('{"type":"nonsense"}')), /doesn't know/);
    // An import whose sender dies: never a whole image, also when the tar looks like one.
    const importing = new Promise<void>((resolve) => {
      const socket = connect(socketPath, () => {
        socket.write(frame(JSON.stringify({ type: "image.import", key: "k", source: "s" })));
        socket.end(frame(Buffer.alloc(10_240)));
      });
      socket.resume().on("close", () => resolve());
    });
    await importing;
    const options = { engine, container };
    assert.equal(await sendRequest({ type: "image.assign", key: "k", source: "s" }, options), false);
    // A run whose client is killed ends its box.
    const run = { box: "b", image: [...(await sendRequest({ type: "image.list" }, options))][0].key, cpus: 1, memoryMib: 512, timeoutMs: 60_000, token: "t", env: spec("sleep").env };
    const events: string[] = [];
    void sendRequest({ type: "run", run }, { ...options, onEvent: ({ type }) => void events.push(type) }).catch(() => {});
    await until("the start", () => events.includes("started"));
    await assert.rejects(sendRequest({ type: "run", run }, options), /has a box already/);
    await sendRequest({ type: "destroy", box: "b" }, options);
    assert.equal(engine.boxlite.live.size, 0);
    assert.equal((await (await made.create(spec("exit"), never())).exited).ok, true);
  } finally {
    await end();
  }
});

test("without a worker the helper ends, also when a box doesn't", { skip }, async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "apex-daemon-"));
  const boxes = { size: 1, destroyAll: () => new Promise(() => {}) } as unknown as Boxes;
  let abandoned = false;
  const server = await startDaemon({
    socketPath: path.join(directory, "s"),
    services: { boxes } as Services,
    graceMs: 20,
    endMs: 20,
    onAbandoned: () => (abandoned = true),
    log() {},
  });
  try {
    await until("the end", () => abandoned, 2_000);
  } finally {
    server.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a box given up before it began is forgotten", async () => {
  const runtime = { mounts: [], node: "node", runner: "", certificates: "", env: {} };
  const boxes = new Boxes({ boxlite: new FakeBoxlite("/nowhere"), runtime, allowNet: [], guestDirectory: "/nowhere", copiesDirectory: "/nowhere", cpuLimits: true, share: shareForTests, log() {} });
  await assert.rejects(boxes.probe("/nowhere", AbortSignal.abort()));
  await wait(0);
  assert.equal(boxes.size, 0);
});

test("the relay streams, and hides who asks", async () => {
  const seen: Record<string, unknown>[] = [];
  const server = createServer((incoming, response) => {
    seen.push({ url: incoming.url, ...incoming.headers });
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write("first\n");
    incoming.on("data", (chunk) => response.end(chunk));
  });
  const directory = mkdtempSync(path.join(tmpdir(), "apex-relay-"));
  const target = path.join(directory, "relay.sock");
  await new Promise<void>((resolve) => server.listen(target, resolve));
  assert.equal(await checkRelay(target), null);
  assert.equal(await checkRelay("/nowhere"), "ENOENT");
  const relay = await startRelay(target, 0, () => {});
  const { port, address } = relay.address() as AddressInfo;
  assert.equal(address, "127.0.0.1");
  try {
    const ask = (url: string, onAnswer?: (send: (text: string) => void) => void) =>
      new Promise<[number, string]>((resolve, reject) => {
        const call = request({ port, host: "127.0.0.1", path: url, method: "POST", headers: { "x-forwarded-for": "1.2.3.4", authorization: "Bearer t" } }, (answer) => {
          let text = "";
          answer.on("data", (chunk) => {
            text += chunk;
            // The first piece came while the request was still open.
            onAnswer?.((more) => call.end(more));
            onAnswer = undefined;
          });
          answer.on("end", () => resolve([answer.statusCode!, text]));
        });
        call.on("error", reject);
        if (onAnswer) call.flushHeaders();
        else call.end();
      });
    assert.deepEqual(await ask("/api/runner/runs/1", (send) => send("second")), [200, "first\nsecond"]);
    assert.equal((await ask("/api/sessions"))[0], 403);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, "/api/runner/runs/1");
    assert.equal(seen[0].authorization, "Bearer t");
    assert.equal(seen[0]["x-forwarded-for"], undefined);
    // A body without a length on a method that seldom has one stays a body.
    const smuggled = await new Promise<number>((resolve, reject) => {
      const call = request({ port, host: "127.0.0.1", path: "/api/runner/runs/2", method: "DELETE", headers: { "transfer-encoding": "chunked" } }, (answer) => {
        answer.resume().on("end", () => resolve(answer.statusCode!));
      });
      call.on("error", reject);
      call.end("GET /api/sessions HTTP/1.1\r\nhost: x\r\n\r\n");
    });
    assert.equal(smuggled, 200);
    assert.deepEqual(seen.map(({ url }) => url), ["/api/runner/runs/1", "/api/runner/runs/2"]);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    assert.equal((await ask("/api/runner/runs/1"))[0], 502);
  } finally {
    relay.closeAllConnections();
    relay.close();
    server.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("cgroups: the container's processes make room for the boxes'", () => {
  const root = mkdtempSync(path.join(tmpdir(), "apex-cgroup-"));
  try {
    assert.match(prepareCgroup(root)!, /cgroup v2/);
    writeFileSync(path.join(root, "cgroup.controllers"), "cpuset cpu memory\n");
    writeFileSync(path.join(root, "cgroup.procs"), "1\n");
    assert.match(prepareCgroup(root)!, /no pids controller/);
    writeFileSync(path.join(root, "cgroup.controllers"), "cpuset cpu io memory pids\n");
    assert.equal(prepareCgroup(root), null);
    assert.equal(readFileSync(path.join(root, "helper/cgroup.procs"), "utf8"), "1");
    assert.equal(readFileSync(path.join(root, "cgroup.subtree_control"), "utf8"), "+cpu +memory +pids");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
