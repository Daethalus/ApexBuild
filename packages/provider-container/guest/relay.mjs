// The relay's helper container, for a worker whose own files can't be mounted
// into a run: it answers on a Unix socket in a volume the runs share, and
// passes each connection on to the worker. It ends when the worker does: then
// its stdin closes.
//
//   node relay.mjs <port> <host>…   to the worker's loopback port, by the first
//                                   of the hosts that answers
//   node relay.mjs                  over stdin and stdout (tunnel.mjs)
import { chmodSync, rmSync } from "node:fs";
import net from "node:net";

import { createTunnel } from "./tunnel.mjs";

const socket = `${process.env.APEX_TEST_ROOT ?? ""}/run/apex/relay.sock`;
const [port, ...hosts] = process.argv.slice(2);

function connect(client) {
  client.on("error", () => client.destroy());
  const attempt = (index) => {
    const host = hosts[index];
    if (!host || client.destroyed) return client.destroy();
    const worker = net.connect({ host, port: Number(port), allowHalfOpen: true });
    let connected = false;
    worker.on("connect", () => {
      connected = true;
      // The one that works goes first from now on.
      if (index > 0) hosts.unshift(...hosts.splice(index, 1));
      client.pipe(worker);
      worker.pipe(client);
      client.resume();
      client.on("close", () => worker.destroy());
    });
    worker.on("error", () => (connected ? client.destroy() : attempt(index + 1)));
    worker.on("close", () => connected && client.destroy());
  };
  attempt(0);
}

const tunnel = port ? null : createTunnel(process.stdout);
const server = net.createServer({ allowHalfOpen: true, pauseOnConnect: true }, (client) => {
  if (!tunnel) return connect(client);
  tunnel.open(client);
  client.resume();
});

rmSync(socket, { force: true });
server.listen(socket, () => {
  chmodSync(socket, 0o666);
  process.stdout.write("APEX-READY\n");
});
process.stdin.setEncoding("latin1").on("data", (text) => tunnel?.receive(text));
process.stdin.on("end", () => process.exit(0)).on("error", () => process.exit(0));
