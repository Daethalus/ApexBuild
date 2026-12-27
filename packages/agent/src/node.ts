// Running Node inside Electron. The packaged desktop app has no `node` of its
// own: Electron's binary acts as Node while `ELECTRON_RUN_AS_NODE` is set, and
// opens an app window without it. The variable must not reach the commands an
// agent runs (an `electron .` in a repository would behave as Node), so the
// runner drops it from its own environment first thing, and whoever starts
// `process.execPath` as Node adds it for that one process.

export const ELECTRON_RUN_AS_NODE = "ELECTRON_RUN_AS_NODE";

/** Whether `process.execPath` is Electron's binary, also while it acts as Node. */
export const isElectron = (
  versions: Readonly<Record<string, string | undefined>> = process.versions
): boolean => versions.electron !== undefined;

/** What `process.execPath` needs in its environment to run a script as Node. */
export function nodeEnv(electron = isElectron()): Record<string, string> {
  return electron ? { [ELECTRON_RUN_AS_NODE]: "1" } : {};
}

/** Take the variable out of `env`, before anything inherits it. */
export function dropElectronRunAsNode(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of Object.keys(env)) {
    if (name.toUpperCase() === ELECTRON_RUN_AS_NODE) delete env[name];
  }
}
