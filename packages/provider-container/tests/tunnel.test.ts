import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import net, { type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { buffer } from "node:stream/consumers";
import { test, type TestContext } from "node:test";

import { createTunnel } from "../guest/tunnel.mjs";
import { until } from "./helpers.ts";

async function listen(t: TestContext, onConnection: (socket: Socket) => void): Promise<number> {
  const sockets = new Set<Socket>();
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket.on("error", () => {}));
    onConnection(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    for (const socket of sockets) socket.destroy();
  });
  return (server.address() as AddressInfo).port;
}

/** What the helper container and the worker are to each other, with `target` behind the worker. */
async function connected(t: TestContext, target: (socket: Socket) => void) {
  const targetPort = await listen(t, target);
  const [there, back] = [new PassThrough(), new PassThrough()];
  const wire = { text: "", bytes: 0 };
  const helper = createTunnel(there);
  const worker = createTunnel(back, () => net.connect({ host: "127.0.0.1", port: targetPort, allowHalfOpen: true }));
  for (const [pipe, end] of [[there, worker], [back, helper]] as const) {
    pipe.setEncoding("latin1").on("data", (text: string) => {
      wire.bytes += text.length;
      if (wire.text.length < 1e6) wire.text += text;
      end.receive(text);
    });
  }
  const port = await listen(t, (socket) => helper.open(socket));
  const client = (): Socket => {
    const socket = net.connect({ host: "127.0.0.1", port, allowHalfOpen: true });
    t.after(() => socket.destroy());
    return socket.on("error", () => {});
  };
  return { client, helper, worker, wire };
}

test("every byte arrives, both ways and on many connections, and only text is on the way", async (t) => {
  const { client, wire } = await connected(t, (socket) => void socket.pipe(socket));
  // Podman's client would detach at Ctrl+P Ctrl+Q.
  const detach = Buffer.from([0x10, 0x11, 0x0a, 0x00, 0xff]);
  await Promise.all(
    Array.from({ length: 20 }, async (_, index) => {
      const data = Buffer.concat([detach, randomBytes(index * 40_000), detach]);
      const socket = client();
      socket.end(data);
      assert.ok(data.equals(await buffer(socket)), `connection ${index}`);
    })
  );
  assert.match(wire.text, /^[\x20-\x7e\n]+$/);
});

test("one that nobody reads from holds up no other, and waits", async (t) => {
  const endless = Buffer.alloc(64 * 1024);
  const { client, wire } = await connected(t, (socket) => {
    socket.once("data", (first) => {
      if (first.toString() === "echo") return void socket.end("answer");
      const more = () => {
        while (!socket.destroyed && socket.write(endless));
      };
      socket.on("drain", more);
      more();
    });
  });
  const stalled = client();
  stalled.pause();
  stalled.write("all");
  let before = -1;
  await until("it stops", async () => {
    const same = wire.bytes === before && wire.bytes > 0;
    before = wire.bytes;
    await new Promise((resolve) => setTimeout(resolve, 200));
    return same && wire.bytes === before;
  });
  const other = client();
  other.end("echo");
  assert.equal((await buffer(other)).toString(), "answer");
  // It goes on once somebody reads.
  stalled.resume();
  await until("it goes on", () => wire.bytes > before + 2_000_000);
});

test("cut off at one end, cut off at the other", async (t) => {
  const targets: Socket[] = [];
  const { client, helper, worker } = await connected(t, (socket) => void targets.push(socket.resume()));
  const closed = (socket: Socket) => new Promise<void>((resolve) => void (socket.destroyed ? resolve() : socket.on("close", () => resolve())));
  const open = async () => {
    const count = targets.length;
    const socket = client().resume();
    socket.write("x");
    await until("it is through", () => targets.length > count);
    return [socket, targets.at(-1)!] as const;
  };
  const [first, firstTarget] = await open();
  // Its own side is still open, as with a runner that was killed.
  firstTarget.on("end", () => firstTarget.end());
  first.destroy();
  await closed(firstTarget);
  const [second, secondTarget] = await open();
  second.on("end", () => second.end());
  secondTarget.destroy();
  await closed(second);
  const [third, thirdTarget] = await open();
  third.on("end", () => third.end());
  thirdTarget.on("end", () => thirdTarget.end());
  helper.close();
  worker.close();
  await Promise.all([closed(third), closed(thirdTarget)]);
});

// The helper's end, which is always on Linux. Windows resets a TCP connection that is closed like this.
test("an answer before the end of the request arrives whole", { skip: process.platform === "win32" && "needs a Unix socket" }, async (t) => {
  const sent = new PassThrough().resume();
  const tunnel = createTunnel(sent);
  const folder = mkdtempSync(path.join(tmpdir(), "apex-tunnel-"));
  const place = path.join(folder, "relay.sock");
  const server = net.createServer({ allowHalfOpen: true }, (client) => tunnel.open(client));
  await new Promise<void>((resolve) => server.listen(place, resolve));
  const socket = net.connect({ path: place, allowHalfOpen: true }).on("error", () => {});
  t.after(() => {
    socket.destroy();
    server.close();
    rmSync(folder, { recursive: true, force: true });
  });
  socket.write("a request that goes on");
  await new Promise((resolve) => sent.once("data", resolve));
  const answer = randomBytes(3_000_000);
  tunnel.receive(`D 1 ${answer.toString("base64")}\nE 1 \nR 1 \n`);
  assert.ok(answer.equals(await buffer(socket)));
  // What is still on its way for one that is gone does nothing.
  tunnel.receive("D 1 eA==\nA 1 5\nE 1 \nR 1 \nnot a frame\n");
});
