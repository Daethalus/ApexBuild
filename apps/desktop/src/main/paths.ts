// Where the server, the web app and the runner are.
import path from "node:path";

/**
 * The builds, relative to the repository root, and their places under the
 * packaged app's `resources`. electron-builder.config.cjs and scripts/stage.mjs
 * read the same values from here.
 */
export const BUNDLE = {
  server: { from: "apps/server/dist", to: "server", entry: "index.js" },
  web: { from: "apps/web/dist", to: "web", entry: "index.html" },
  runner: { from: "packages/runner/dist", to: "runner", entry: "index.js" },
} as const;

export type Bundled = { serverEntry: string; webDir: string; runnerEntry: string };

export function bundledPaths(options: {
  packaged: boolean;
  resourcesPath: string;
  /** `apps/desktop` when run from source. */
  appPath: string;
  env: NodeJS.ProcessEnv;
}): Bundled {
  const { packaged, resourcesPath, appPath, env } = options;
  const at = (part: (typeof BUNDLE)[keyof typeof BUNDLE]) =>
    packaged ? path.join(resourcesPath, part.to) : path.resolve(appPath, "../..", part.from);
  const paths = {
    serverEntry: path.join(at(BUNDLE.server), BUNDLE.server.entry),
    webDir: at(BUNDLE.web),
    runnerEntry: path.join(at(BUNDLE.runner), BUNDLE.runner.entry),
  };
  // From source, tests and development can point elsewhere.
  if (!packaged) {
    if (env.APEX_DESKTOP_SERVER_ENTRY) paths.serverEntry = path.resolve(env.APEX_DESKTOP_SERVER_ENTRY);
    if (env.APEX_DESKTOP_WEB_DIR) paths.webDir = path.resolve(env.APEX_DESKTOP_WEB_DIR);
  }
  return paths;
}
