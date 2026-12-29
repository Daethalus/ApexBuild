// Files, as the image cache and the session files need them. The programs used
// here (tar, rm, du, sync) are called without a shell and with paths this
// process chose; none of them follows a symbolic link found in a tree.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { type Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

export type RunOptions = { input?: Readable; output?: Writable; signal?: AbortSignal };

/** Run a program to its end. Resolves with its stdout, unless `output` takes that. */
export async function run(command: string, args: string[], { input, output, signal }: RunOptions = {}): Promise<string> {
  signal?.throwIfAborted();
  const child = spawn(command, args, { stdio: [input ? "pipe" : "ignore", "pipe", "pipe"], signal, killSignal: "SIGKILL" });
  let stdout = "";
  let stderr = "";
  child.stderr!.setEncoding("utf8").on("data", (text: string) => (stderr = (stderr + text).slice(-2_000)));
  if (!output) child.stdout!.setEncoding("utf8").on("data", (text: string) => (stdout += text));
  const ended = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} failed: ${stderr.trim().split("\n").at(-1) || `status ${code}`}`));
    });
  });
  const pipes: Promise<void>[] = [];
  if (input) {
    ended.catch(() => input.destroy());
    pipes.push(
      pipeline(input, takesAll(child.stdin!)).catch(async (error: NodeJS.ErrnoException) => {
        // The program gave up first: it says why.
        if (error.code === "ERR_STREAM_PREMATURE_CLOSE") await ended;
        else child.kill("SIGKILL");
        throw error;
      }),
    );
  }
  if (output) {
    pipes.push(
      pipeline(child.stdout!, output).catch((error) => {
        child.kill("SIGKILL");
        throw error;
      }),
    );
  }
  try {
    // The pipes' errors say more than "killed".
    await all([...pipes, ended]);
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
  return stdout;
}

/**
 * A program's stdin that takes everything, also once the program has read
 * enough: tar ends at the archive's end mark, and a checksum comes after it.
 */
function takesAll(stdin: Writable): Writable {
  stdin.on("error", () => {});
  return new Writable({
    write: (chunk, _encoding, done) => void stdin.write(chunk, () => done()),
    final: (done) => void (stdin.end(), done()),
    destroy: (error, done) => void (error && stdin.destroy(), done(error)),
  });
}

/** Like `Promise.all`, but also a failure is only told when nothing works on it any more. */
export async function all(promises: Promise<unknown>[]): Promise<void> {
  for (const result of await Promise.allSettled(promises)) if (result.status === "rejected") throw result.reason;
}

/** Delete a file or a tree, whatever is in it. `rm` also gets through paths too long for Node. */
export const remove = (target: string) => run("rm", ["-rf", "--one-file-system", "--", target]).then(() => {});

export async function syncPath(target: string): Promise<void> {
  const handle = await open(target, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Replace a small file, so that a crash leaves the old one or the new one. */
export async function writeJson(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.new`;
  await writeFile(temporary, JSON.stringify(value));
  await syncPath(temporary);
  await rename(temporary, file);
  await syncPath(path.dirname(file));
}

export async function sha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
