// Writes guest/* into src/guest-files.ts. The worker brings these files along
// itself, and is bundled into one file: it can't read them from beside its code.
//
//   npm run guest -w @apex/provider-container
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export function guestSource(): string {
  const folder = path.resolve(import.meta.dirname, "../guest");
  const entries = readdirSync(folder)
    // Types are for who imports one of them here.
    .filter((name) => !name.endsWith(".d.mts"))
    .sort()
    .map((name) => `  ${JSON.stringify(name)}: ${JSON.stringify(readFileSync(path.join(folder, name), "utf8"))},\n`);
  return `// Generated from guest/ by scripts/embed-guest.ts. Don't edit: \`npm run guest\`.\nexport const GUEST_FILES: Readonly<Record<string, string>> = {\n${entries.join("")}};\n`;
}

if (process.argv[1] === import.meta.filename) {
  writeFileSync(path.resolve(import.meta.dirname, "../src/guest-files.ts"), guestSource());
}
