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

/**
 * The agent runtimes' files the runner's bundle can't hold: the variable that
 * names each in the server's environment, the npm package it comes in and the
 * path inside that package. scripts/stage.mjs copies these packages to the
 * runner's `node_modules`.
 */
export function agentFiles(platform: NodeJS.Platform, arch: string) {
  const exe = platform === "win32" ? ".exe" : "";
  const target = { win32: "pc-windows-msvc", darwin: "apple-darwin" }[platform as string] ?? "unknown-linux-musl";
  const triple = `${arch === "arm64" ? "aarch64" : "x86_64"}-${target}`;
  return [
    { variable: "APEX_CLAUDE_PATH", name: `@anthropic-ai/claude-agent-sdk-${platform}-${arch}`, file: `claude${exe}` },
    { variable: "APEX_CODEX_PATH", name: `@openai/codex-${platform}-${arch}`, file: `vendor/${triple}/bin/codex${exe}` },
    // Pi takes its package folder, not a file.
    { variable: "PI_PACKAGE_DIR", name: "@earendil-works/pi-coding-agent", file: "" },
  ];
}

/** Those variables for a packaged app, whose runner is in `runnerDir`. */
export function agentEnv(runnerDir: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch) {
  return Object.fromEntries(
    agentFiles(platform, arch).map(({ variable, name, file }) => [variable, path.join(runnerDir, "node_modules", name, file)]),
  );
}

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
