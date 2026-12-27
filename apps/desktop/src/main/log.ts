// A log file with size-based rotation: name.log, name.1.log, name.2.log.
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import path from "node:path";

export class RotatingLog {
  readonly file: string;
  readonly #maxBytes: number;
  readonly #keep: number;
  #size = 0;

  constructor(file: string, maxBytes = 5 * 1024 * 1024, keep = 2) {
    this.file = file;
    this.#maxBytes = maxBytes;
    this.#keep = keep;
    mkdirSync(path.dirname(file), { recursive: true });
    try {
      this.#size = statSync(file).size;
    } catch {
      // Not there yet.
    }
  }

  write(line: string): void {
    const text = `${new Date().toISOString()} ${line}\n`;
    const bytes = Buffer.byteLength(text);
    try {
      if (this.#size > 0 && this.#size + bytes > this.#maxBytes) this.#rotate();
      appendFileSync(this.file, text);
      this.#size += bytes;
    } catch {
      // Logging must never take the app down.
    }
  }

  #rotate(): void {
    const { dir, name, ext } = path.parse(this.file);
    const numbered = (n: number) => (n === 0 ? this.file : path.join(dir, `${name}.${n}${ext}`));
    for (let n = this.#keep; n > 0; n--) {
      try {
        renameSync(numbered(n - 1), numbered(n));
      } catch {
        // That generation doesn't exist yet.
      }
    }
    this.#size = 0;
  }
}

/** Removes the launch token, and anything that looks like one, from a line. */
export function redact(line: string, secrets: string[] = []): string {
  let result = line.replace(/([?&]token=)[^&\s"']+/gi, "$1[redacted]");
  for (const secret of secrets) if (secret) result = result.replaceAll(secret, "[redacted]");
  return result;
}
