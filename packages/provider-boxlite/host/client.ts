// The command the worker starts in the helper with `exec --interactive`, once
// per request: stdin goes to the daemon, its answer to stdout. It knows nothing
// about what it carries, and gets no arguments: they would be visible to all.
import { connect } from "node:net";

import { HELPER_SOCKET } from "../src/protocol.ts";

const socket = connect({ path: process.env.APEX_BOXLITE_SOCKET ?? HELPER_SOCKET, allowHalfOpen: true });
socket.on("error", (error: NodeJS.ErrnoException) => {
  process.stderr.write(`The sandbox helper doesn't answer (${error.code ?? error.message}).\n`);
  process.exit(3);
});
// The end of stdin is passed on as the end of the request; the answer still comes.
process.stdin.on("error", () => socket.end());
process.stdin.pipe(socket);
// Nobody reads the answer any more, so nobody wants it.
process.stdout.on("error", () => process.exit(4));
socket.pipe(process.stdout);
// The daemon ends its side only after the answer, or when it dies. stdin may
// still be open then, which would keep both the socket and this process.
for (const event of ["end", "close"]) socket.on(event, () => process.stdout.write("", () => process.exit(0)));
