// Files the server ships next to its code: the migrations (`drizzle/`) and the
// built-in knowledge articles (`knowledge/`). From source they are in
// `apps/server/`, two folders above this file; the build copies them next to
// the bundle.
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** The folder `name` that ships with the server. Throws when it is missing: the build is incomplete. */
export function assetDirectory(name: "drizzle" | "knowledge"): string {
  const candidates = [path.join(here, name), path.join(here, "..", "..", name)];
  const found = candidates.find((dir) => existsSync(dir));
  if (!found) throw new Error(`The server's ${name}/ folder is missing. Looked in ${candidates.join(" and ")}.`);
  return found;
}
