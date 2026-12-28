// Fills the runtime volume from ApexBuild's image, in a container of that
// image. Everything is copied beside its place and then renamed, so `current`
// is there completely or not at all: it may be interrupted, and two may do it
// at once. Runs from stdin, because the volume isn't filled yet; `FILES` (the
// other guest files) is put before this text.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = process.env.APEX_TEST_ROOT ?? "";
const volume = `${root}/opt/apex`;
const current = `${volume}/current`;
const APP = "/app/";

if (!existsSync(current)) {
  // What an interrupted one left. Younger than an hour: another may be at work.
  for (const name of readdirSync(volume)) {
    const file = path.join(volume, name);
    if (name.startsWith(".fill-") && Date.now() - statSync(file).mtimeMs > 3_600_000) rmSync(file, { recursive: true, force: true });
  }
  const work = `${volume}/.fill-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const entry = process.env.APEX_RUNNER_ENTRY;
  if (!entry?.startsWith(APP)) throw new Error("This isn't ApexBuild's image: APEX_RUNNER_ENTRY is missing.");
  mkdirSync(`${work}/node/bin`, { recursive: true });
  mkdirSync(`${work}/guest`);
  execFileSync("cp", ["-L", realpathSync(process.execPath), `${work}/node/bin/node`]);
  // The folder of the runner's bundle, e.g. /app/runner, and the agents'.
  const runner = entry.slice(APP.length).split("/")[0];
  const manifest = { runner: entry.slice(APP.length), env: {} };
  const folders = new Set([runner]);
  for (const name of ["APEX_CLAUDE_PATH", "APEX_CODEX_PATH", "PI_PACKAGE_DIR"]) {
    const value = process.env[name];
    if (!value?.startsWith(APP)) continue;
    manifest.env[name] = value.slice(APP.length);
    folders.add(value.slice(APP.length).split("/")[0]);
  }
  for (const folder of folders) execFileSync("cp", ["-a", `${root}${APP}${folder}`, `${work}/${folder}`]);
  // For images without any: git and curl then trust what ApexBuild's image does.
  const certificates = "/etc/ssl/certs/ca-certificates.crt";
  if (existsSync(certificates)) execFileSync("cp", ["-L", certificates, `${work}/ca-certificates.crt`]);
  for (const [name, text] of Object.entries(FILES)) writeFileSync(`${work}/guest/${name}`, text);
  writeFileSync(`${work}/manifest.json`, JSON.stringify(manifest));
  // On the disk before its name is, or a power cut leaves empty files behind it.
  execFileSync("sync", ["-f", work]);
  try {
    renameSync(work, current);
  } catch (error) {
    rmSync(work, { recursive: true, force: true });
    if (!existsSync(current)) throw error;
  }
}
