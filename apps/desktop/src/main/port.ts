// The local server's port: the same one at every start when it is free.
import { connect, createServer } from "node:net";

export const DEFAULT_PORT = 47800;
const HOST = "127.0.0.1";

/** Something answers on the port (it may listen on 0.0.0.0, which `listen` alone misses on some systems). */
function answers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: HOST, port });
    const done = (result: boolean) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(500, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

export async function isPortFree(port: number): Promise<boolean> {
  if (await answers(port)) return false;
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen({ host: HOST, port, exclusive: true }, () => server.close(() => resolve(true)));
  });
}

/** The remembered port if free, else the first free one from 47800. */
export async function choosePort(
  remembered: number | null,
  isFree: (port: number) => Promise<boolean> = isPortFree,
): Promise<number> {
  if (remembered !== null && (await isFree(remembered))) return remembered;
  for (let port = DEFAULT_PORT; port < DEFAULT_PORT + 100; port++) {
    if (await isFree(port)) return port;
  }
  throw new Error(`No free port between ${DEFAULT_PORT} and ${DEFAULT_PORT + 99}.`);
}
