// Runner output, forwarded to the worker's console by the local provider.
// Routine logs go to stdout; stderr is reserved for the fatal error that
// ended the process, because the launcher reports its last line to the user.
// Every line is masked with the run's secret values (`redact.ts`).
import { redactDeep, redactText } from "./redact.ts";

const clean = (arg: unknown): unknown => {
  if (typeof arg === "string") return redactText(arg);
  if (arg instanceof Error) {
    const error = new Error(redactText(arg.message));
    error.name = arg.name;
    if (arg.stack) error.stack = redactText(arg.stack);
    return error;
  }
  return redactDeep(arg);
};

export function log(...args: unknown[]) {
  console.log(`[${new Date().toISOString()}]`, ...args.map(clean));
}

export function fatal(message: string): never {
  console.error(`Fatal: ${redactText(message)}`);
  process.exit(1);
}
