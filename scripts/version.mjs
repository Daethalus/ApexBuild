// Prints ApexBuild's version: the image's tag, which a released app or worker
// asks the registry for (`release()` in apps/server/src/worker.ts). The desktop
// app has a version of its own in its installers' names; the two must be the same.
import { readFileSync } from "node:fs";

const read = (name) => JSON.parse(readFileSync(new URL(`../apps/${name}/package.json`, import.meta.url), "utf8")).version;

const version = read("server");
if (read("desktop") !== version) {
  console.error(`apps/server has version ${version} and apps/desktop ${read("desktop")}. Give both the same.`);
  process.exit(1);
}
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`"${version}" can't be an image's tag. Use a version such as 1.2.0.`);
  process.exit(1);
}
console.log(version);
