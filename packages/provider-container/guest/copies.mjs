// Looks after the worker's copies of repositories, in a container of ApexBuild's
// image without any session's files. Each is a directory of /copies:
//
//   <repository id>/repository.git   complete, from the moment it has this name
//   <repository id>/new              a clone in the making
//
//   node copies.mjs update           {"id", "url", "env", "certificates"?} on stdin → {"bytes": number}
//   node copies.mjs list             → [{"id", "bytes", "complete"}, …]
//   node copies.mjs remove <id>
//
// `env` is git's, with the token: it is on stdin and nowhere else. One works on a copy
// at a time, but clones in sessions read it meanwhile, and borrow from it later:
// **an object that was in it once is never dropped**, also when its branch is
// gone. So nothing here may prune: no `git gc`, no `repack -a`.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const copies = `${process.env.APEX_TEST_ROOT ?? ""}/copies`;
/** Each fetch adds a pack. Reading gets slower with many. */
const MAX_PACKS = 10;
/** A connection that says nothing this long is given up: the other copies wait for this one. */
const SILENT_S = 300;

const place = (id) => {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("That isn't a repository's id.");
  return `${copies}/${id}`;
};
const bytesOf = (dir) => Number(execFileSync("du", ["-skD", dir], { encoding: "utf8" }).split("\t")[0]) * 1024;

/** What a git that was killed left: its locks stop every later one, and its half packs only take space. */
function tidy(repository) {
  for (const name of readdirSync(repository, { recursive: true })) {
    const file = path.basename(name);
    if (file.endsWith(".lock") || (file.startsWith("tmp_") && name.startsWith("objects"))) rmSync(path.join(repository, name), { recursive: true, force: true });
  }
}

/** It has what its branches point to. Clones can't borrow from one that hasn't: see the runner's git/workspace.ts. */
function isSound(repository) {
  try {
    execFileSync("git", [`--git-dir=${repository}`, "for-each-ref", "--format=%(objecttype)"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function update({ id, url, env, certificates }) {
  const dir = place(id);
  const repository = `${dir}/repository.git`;
  const fresh = `${dir}/new`;
  mkdirSync(dir, { recursive: true });
  rmSync(fresh, { recursive: true, force: true });
  if (certificates) {
    // A company's own certificate authority, beside those of this image.
    env.GIT_SSL_CAINFO = `${dir}/ca.pem`;
    const bundle = "/etc/ssl/certs/ca-certificates.crt";
    writeFileSync(env.GIT_SSL_CAINFO, `${existsSync(bundle) ? readFileSync(bundle, "utf8") : ""}\n${certificates}\n`);
  }
  const git = (...args) =>
    execFileSync("git", ["-c", "http.lowSpeedLimit=1", "-c", `http.lowSpeedTime=${SILENT_S}`, ...args], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: "/tmp", ...env },
      stdio: ["ignore", "ignore", "pipe"],
      maxBuffer: 16 * 1024 * 1024,
    });
  if (existsSync(repository) && isSound(repository)) {
    tidy(repository);
    git(
      "-C", repository, "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "fetch.unpackLimit=1",
      "fetch", "--quiet", "--prune", "--no-tags", "--no-write-fetch-head", "--", url,
      "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*",
    );
  } else {
    // Nothing of this image's git templates. The address isn't needed later: it comes with each update.
    git("clone", "--quiet", "--bare", "--template=", "--", url, fresh);
    execFileSync("sync", ["-f", fresh]);
    // A damaged one goes: what borrowed from it finds the same again in this one.
    rmSync(repository, { recursive: true, force: true });
    renameSync(fresh, repository);
  }
  const packs = readdirSync(`${repository}/objects/pack`).filter((name) => name.endsWith(".pack")).length;
  // Puts small packs together with all that is in them, reachable or not.
  if (packs > MAX_PACKS) git("-C", repository, "repack", "--quiet", "--geometric=2", "-d");
  return { bytes: bytesOf(dir) };
}

const list = () =>
  readdirSync(copies).map((id) => ({
    id,
    bytes: bytesOf(`${copies}/${id}`),
    complete: existsSync(`${copies}/${id}/repository.git`),
  }));

async function input() {
  let text = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) text += chunk;
  return JSON.parse(text);
}

const [command, id] = process.argv.slice(2);
try {
  if (command === "update") process.stdout.write(JSON.stringify(update(await input())));
  else if (command === "list") process.stdout.write(JSON.stringify(list()));
  else if (command === "remove") rmSync(place(id), { recursive: true, force: true });
  else throw new Error(`"${command}" is unknown.`);
} catch (error) {
  // Of git the last lines, which say what is wrong; not Node's own words, which repeat the command.
  const said = error.stderr?.toString().trim().split("\n").slice(-3).join("\n");
  process.stderr.write(`${said || error.message}\n`, () => process.exit(1));
}
