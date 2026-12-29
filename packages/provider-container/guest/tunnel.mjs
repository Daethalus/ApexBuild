// Many connections over one pair of pipes: how the relay's helper container and
// the worker reach each other where no network leads from one to the other. Both
// ends run this; the worker imports it too (`src/relay.ts`).
//
// A frame is a line: what it is, the connection's number, and what goes with it.
//
//   O 7            a new connection
//   D 7 aGVsbG8=   data, in base64
//   A 7 70000      the other end passed 70000 bytes on
//   E 7            no more data from this end
//   R 7            cut off
//
// Text, because an engine's client may look into what it passes on: Podman's
// detaches when it sees Ctrl+P Ctrl+Q.

/**
 * How many bytes of one connection may be on the way. One that nobody reads
 * from so holds up no other, and doesn't fill the memory. Nothing else limits
 * the pipes: both ends always read them, or they could wait for each other.
 */
const WINDOW = 256 * 1024;
/**
 * The other end hears of so many at a time. Not of every few: on the way to a
 * virtual machine a small packet can hold up the next one for 40 ms.
 */
const REPORT = WINDOW / 4;

/**
 * @param {import("node:stream").Writable} output to the other end
 * @param {() => import("node:net").Socket} [accept] makes the connection for one the other end opened
 */
export function createTunnel(output, accept) {
  const connections = new Map();
  let last = 0;
  let closed = false;
  let rest = "";
  let waiting = "";

  // What comes up at once goes out in one piece, for the same reason.
  const flush = () => {
    if (!closed) output.write(waiting);
    waiting = "";
  };
  const send = (kind, id, value = "") => {
    if (!waiting) setImmediate(flush);
    waiting += `${kind} ${id} ${value}\n`;
  };

  // `socket` has to be half-open: each direction ends by itself.
  const join = (id, socket) => {
    const connection = { socket, onTheWay: 0, passedOn: 0, otherEnded: false };
    connections.set(id, connection);
    let ended = false;
    socket.on("data", (chunk) => {
      connection.onTheWay += chunk.length;
      if (connection.onTheWay >= WINDOW) socket.pause();
      send("D", id, chunk.toString("base64"));
    });
    socket.on("end", () => {
      ended = true;
      send("E", id);
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      if (connections.delete(id) && !(ended && connection.otherEnded)) send("R", id);
    });
  };

  const handle = (line) => {
    const [kind, number, value = ""] = line.split(" ");
    const id = Number(number);
    if (kind === "O") return void (accept && join(id, accept()));
    const connection = connections.get(id);
    // Closed here while this was on the way, or not a frame.
    if (!connection) return;
    const { socket } = connection;
    if (kind === "D") {
      const data = Buffer.from(value, "base64");
      socket.write(data, () => {
        connection.passedOn += data.length;
        if (connection.passedOn < REPORT || !connections.has(id)) return;
        send("A", id, connection.passedOn);
        connection.passedOn = 0;
      });
    } else if (kind === "A") {
      connection.onTheWay -= Number(value);
      if (connection.onTheWay < WINDOW) socket.resume();
    } else if (kind === "E") {
      connection.otherEnded = true;
      socket.end();
    } else if (kind === "R") {
      connections.delete(id);
      // An answer that came before the end of the request: the rest of it goes out first.
      if (connection.otherEnded) socket.end(() => socket.destroy());
      else socket.destroy();
    }
  };

  return {
    /** Carry a connection to the other end. */
    open(socket) {
      send("O", ++last);
      join(last, socket);
    },
    /** What came from the other end, in pieces of any size. */
    receive(text) {
      const lines = (rest + text).split("\n");
      rest = lines.pop();
      for (const line of lines) if (!closed) handle(line);
    },
    /** The other end is gone, and all connections with it. */
    close() {
      closed = true;
      for (const { socket } of connections.values()) socket.destroy();
      connections.clear();
    },
  };
}
