// The only code that reads a session's files, in a container without network:
// an agent wrote them.
//
//   node files.mjs state              /archive → {"complete": boolean}
//   node files.mjs pack               /files → /archive, → {"bytes": number, "free": number}
//   node files.mjs unpack             /archive → /files
//   node files.mjs measure <n>        /measure/0 … /measure/<n-1> → {"sizes": [bytes, …], "free": number}
//
// `free` is what the volumes' disk has left.
// Exit status 4: the archive is damaged.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { open, rename, rm, stat, statfs } from "node:fs/promises";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { constants, createZstdCompress, createZstdDecompress } from "node:zlib";

const root = process.env.APEX_TEST_ROOT ?? "";
const files = `${root}/files`;
const archive = `${root}/archive/files.tar.zst`;
const part = `${root}/archive/part`;
// Owners by number, because the names are another image's; hard links, symlinks
// and modes are tar's own business.
const TAR = ["--numeric-owner", "--xattrs", "--xattrs-include=user.*"];

function tar(args, stdio) {
  const child = spawn("tar", args, { stdio });
  const exited = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`tar failed (${code}).`))));
  });
  // Awaited below; a pipeline that fails first must not leave it unhandled.
  exited.catch(() => {});
  return { child, exited };
}

const hashing = (hash) =>
  new Transform({
    transform(chunk, _encoding, done) {
      hash.update(chunk);
      done(null, chunk);
    },
  });

async function free(path) {
  const { bavail, bsize } = await statfs(path);
  return bavail * bsize;
}

async function sync(path) {
  const handle = await open(path, "r");
  await handle.sync();
  await handle.close();
}

async function pack() {
  await rm(part, { force: true });
  const written = createHash("sha256");
  const { child, exited } = tar(["--create", "--sparse", "--one-file-system", ...TAR, "--directory", files, "--file", "-", "."], [
    "ignore",
    "pipe",
    "inherit",
  ]);
  await pipeline(
    child.stdout,
    hashing(written),
    createZstdCompress({ params: { [constants.ZSTD_c_checksumFlag]: 1 } }),
    createWriteStream(part, { mode: 0o600 })
  );
  await exited;
  await sync(part);
  const read = createHash("sha256");
  await pipeline(
    createReadStream(part),
    createZstdDecompress(),
    new Writable({
      write(chunk, _encoding, done) {
        read.update(chunk);
        done();
      },
    })
  );
  if (read.digest("hex") !== written.digest("hex")) throw new Error("The archive didn't read back as it was written.");
  // Only a complete archive has the name.
  await rename(part, archive);
  await sync(`${root}/archive`);
  console.log(JSON.stringify({ bytes: (await stat(archive)).size, free: await free(archive) }));
}

async function unpack() {
  const { child, exited } = tar(["--extract", "--same-permissions", "--same-owner", ...TAR, "--directory", files, "--file", "-"], [
    "pipe",
    "inherit",
    "inherit",
  ]);
  const packed = createReadStream(archive);
  exited.catch(() => packed.destroy());
  // tar ends at the archive's end mark. What follows is read all the same: the
  // checksum comes last.
  const { stdin } = child;
  stdin.on("error", () => {});
  const all = new Writable({
    write: (chunk, _encoding, done) => void stdin.write(chunk, () => done()),
    final: (done) => void (stdin.end(), done()),
    destroy: (error, done) => void (error && stdin.destroy(), done(error)),
  });
  try {
    await pipeline(packed, createZstdDecompress(), all);
  } catch (error) {
    if (/^(ZSTD|Z_|ERR_ZSTD)/.test(error.code ?? "")) process.exit(4);
    // tar that gave up first (a full disk) says why.
    await exited;
    throw error;
  }
  await exited;
  // The archive is deleted next: a power failure must not find neither.
  await promisify(execFile)("sync", ["--file-system", files]);
}

async function measure(count) {
  const sizes = [];
  for (let index = 0; index < count; index++) {
    const child = spawn("du", ["--summarize", "--block-size=1", "--one-file-system", `${root}/measure/${index}/`], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let text = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (text += chunk));
    await new Promise((resolve) => child.on("close", resolve));
    const bytes = Number.parseInt(text, 10);
    sizes.push(Number.isFinite(bytes) ? bytes : null);
  }
  console.log(JSON.stringify({ sizes, free: await free(`${root}/measure/0/`) }));
}

const [command, argument] = process.argv.slice(2);
try {
  if (command === "state") console.log(JSON.stringify({ complete: existsSync(archive) }));
  else if (command === "pack") await pack();
  else if (command === "unpack") await unpack();
  else if (command === "measure") await measure(Number(argument));
  else throw new Error(`Unknown command ${command}.`);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
