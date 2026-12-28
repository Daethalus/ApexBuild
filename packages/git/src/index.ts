// The git CLI package: runGit, gitVersion, gitEnv, URL helpers and the clone
// safety check. The implementation lives in small modules so the CLI wrapper
// can be used by the clone check without a module cycle. The backend has no
// git binary and imports only `@apex/git/url`.
export { GitError, gitVersion, runGit } from "./run.ts";
export type { RunGitOptions } from "./run.ts";
export { gitEnv } from "./env.ts";
export type { GitAuth, GitEnvOptions } from "./env.ts";
export {
  basicAuth,
  isRepositoryName,
  parseRepositoryUrl,
  redact,
  suggestName,
  webLinks,
} from "./url.ts";
export type { ParsedRepositoryUrl, WebLinks } from "./url.ts";
export { borrowedFrom, checkClone, checkLocalClone } from "./clone-check.ts";
export type { CheckCloneOptions, CloneCheck } from "./clone-check.ts";
