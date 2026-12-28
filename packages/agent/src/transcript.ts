// Helpers for runtime transcripts: the SDK session a runtime saves at
// `AgentContext.transcript` and continues from `AgentRequest.resume`. Each runtime has its own format, but all are
// JSON lines, and all hold the working directory's path wherever a tool
// call or its result named a file. Every run works in a new directory, so a
// resumed transcript has its paths moved to the new one.
import { readFile } from "node:fs/promises";

/**
 * The JSON objects of a transcript file, one per line, as text. Lines that
 * aren't one are dropped: the last line of a transcript saved while the SDK
 * was writing to it can be cut off.
 */
export async function readJsonLines(file: string): Promise<string[]> {
  const text = await readFile(file, "utf8");
  return text.split("\n").filter((line) => {
    if (!line.trim()) return false;
    try {
      const value: unknown = JSON.parse(line);
      return typeof value === "object" && value !== null && !Array.isArray(value);
    } catch {
      return false;
    }
  });
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** How a string appears inside a JSON string literal. */
const inJson = (text: string) => JSON.stringify(text).slice(1, -1);

/**
 * `line` (JSON text) with the directory `from` replaced by `to` wherever it
 * names that directory or something inside it, not a longer name that
 * merely starts the same. Windows paths are also matched with forward
 * slashes, as some tools print them.
 */
export function rebasePaths(line: string, from: string, to: string): string {
  if (!from || !to || from === to) return line;
  const pairs = new Map([[inJson(from), inJson(to)]]);
  if (from.includes("\\")) pairs.set(inJson(from.replaceAll("\\", "/")), inJson(to.replaceAll("\\", "/")));
  let out = line;
  for (const [a, b] of pairs) {
    out = out.replace(new RegExp(`${escapeRegExp(a)}(?![\\w.-])`, "g"), () => b);
  }
  return out;
}
