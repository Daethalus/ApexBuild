// The `docker` command of `fake-docker.ts`: like the real client it only passes
// on what it is asked to the engine behind a socket, and its input and output.
// Lines of JSON both ways. APEX_FAKE_DOCKER is in the script that starts this.
import { existsSync } from "node:fs";
import net from "node:net";

const [folder, ...args] = process.argv.slice(2);
// As a command that isn't there.
if (existsSync(`${folder}/missing`)) process.exit(127);

const socket = net.connect(`${folder}/docker.sock`);
let code = null;
let text = "";
socket.on("error", () => {
  if (code !== null) return;
  process.stderr.write("Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\n");
  process.exitCode = 1;
  process.stdin.destroy();
});
socket.on("connect", () => {
  socket.write(`${JSON.stringify({ args, env: process.env })}\n`);
  process.stdin.on("data", (chunk) => socket.write(`${JSON.stringify({ input: chunk.toString("base64") })}\n`));
  process.stdin.on("end", () => socket.write(`${JSON.stringify({ end: true })}\n`));
});
socket.setEncoding("utf8").on("data", (chunk) => {
  const lines = (text + chunk).split("\n");
  text = lines.pop();
  for (const line of lines) {
    const { out, err, exit } = JSON.parse(line);
    if (out) process.stdout.write(Buffer.from(out, "base64"));
    if (err) process.stderr.write(Buffer.from(err, "base64"));
    if (exit !== undefined) code = exit;
  }
});
socket.on("close", () => {
  if (code === null && !process.exitCode) process.stderr.write("error during connect: EOF\n");
  process.exitCode = code ?? 1;
  process.stdin.destroy();
});
