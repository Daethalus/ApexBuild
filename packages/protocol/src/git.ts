// Git repositories, access tokens and GitHub Apps, shared by the app's
// settings API and the runner. Tokens and app keys are accepted but never
// returned: `GitCredential` only carries a token's last four characters.
//
// Repositories belong to a workspace; git access belongs to people. Each user keeps their own access tokens, GitHub
// connections and commit author, for every workspace, and a run reaches only
// the repositories its user can.

/** An access token pasted by a user, or a connection to an installation of the server's GitHub App. */
export type GitCredentialKind = "token" | "github-app";

export type GitCredential = {
  id: string;
  kind: GitCredentialKind;
  name: string;
  /** Lowercase `host[:port]`. A repository can use only a credential of its own host. */
  host: string;
  username: string;
  /** The token's last 4 characters. Null for a GitHub App connection. */
  tokenHint: string | null;
  /** Null for a token. */
  githubInstallation: GitHubInstallationInfo | null;
  /**
   * False when the token can't be decrypted with the current key, or, for a
   * connection, when the server's GitHub App is gone or its key can't be read.
   */
  readable: boolean;
  /** True when ApexBuild can list the token's repositories through the host's API (github.com). */
  canListRepositories: boolean;
  /** How many workspace repositories it is your access to (`RepositoryAccess`). */
  repositories: number;
  createdAt: string;
  lastUsedAt: string | null;
};

/** A user's connection to an installation of the server's GitHub App. */
export type GitHubInstallationInfo = {
  /** The GitHub account it is installed on. */
  account: string;
  accountType: "User" | "Organization";
  repositorySelection: "all" | "selected";
  suspended: boolean;
  /** Where the account chooses the repositories the app may use. */
  manageUrl: string;
  /** Whether push tokens may change `.github/workflows`. */
  allowWorkflowChanges: boolean;
};

/** The server's GitHub App, as anyone signed in may see it. */
export type GitHubAppSummary = {
  slug: string;
  name: string;
  /** The account that owns the app. */
  owner: string;
  ownerType: "User" | "Organization";
  /** Whether any GitHub account may install it, or only its owner. */
  public: boolean;
  /** `https://github.com/apps/<slug>`. */
  appUrl: string;
  /** The app's settings on GitHub, where it can be deleted. */
  settingsUrl: string;
  /** `https://github.com/apps/<slug>/installations/new`. */
  installUrl: string;
};

/** An installation of the server's GitHub App on a GitHub account. */
export type GitHubAppInstallation = {
  id: number;
  account: string;
  accountType: "User" | "Organization";
  repositorySelection: "all" | "selected";
  suspended: boolean;
  /** Where the account chooses the repositories the app may use. */
  manageUrl: string;
  /**
   * How many people connected it, on the server admins' Settings → GitHub
   * App. Always 0 in the Connect GitHub chooser: who else connected an
   * installation isn't a user's business.
   */
  users: number;
  /** Whether you connected it already (the Connect GitHub chooser). */
  connected: boolean;
};

/** Response of `GET /api/github-app`. */
export type GitHubAppResponse = {
  app: GitHubAppSummary | null;
  /** Server admins only. */
  installations?: GitHubAppInstallation[];
  /** Server admins only: why the installations couldn't be listed. */
  installationsError?: string;
};

/** Body of `POST /api/github-app`. */
export type CreateGitHubAppInput = {
  /** The organization to create the app in; empty for the admin's own account. */
  organization?: string;
  /** The app's name on GitHub; at most 34 characters, unique across GitHub. */
  name?: string;
  /** Whether any GitHub account may install it (default), or only its owner. */
  public?: boolean;
  /** `/onboarding` to come back from GitHub to the welcome setup, not the app's settings. */
  returnTo?: string;
};

/** Response of `POST /api/github-app`: what the browser posts to GitHub. */
export type GitHubAppManifestForm = {
  /** GitHub's "new app" URL, with the state. */
  action: string;
  /** The manifest, as the JSON string GitHub expects in the `manifest` field. */
  manifest: string;
};

/** Response of `GET /api/account/github/installations`. */
export type GitHubConnectChoices = {
  /** The installations this user may connect; null when they need to authorize again. */
  installations: GitHubAppInstallation[] | null;
  /** Where to install the app on another account. */
  installUrl: string;
};

/** Body of `POST /api/account/github/installations`. */
export type ConnectGitHubInstallationInput = {
  installationId: number;
};

/** A repository a token can see on its host, offered when adding a repository. */
export type HostRepository = {
  /** `owner/name` as the host shows it. */
  fullName: string;
  /** The HTTPS URL to add, e.g. `https://github.com/acme/web`. */
  url: string;
  description: string;
  private: boolean;
  archived: boolean;
  /** True when the token's account can't push to it. False doesn't promise the token can. */
  readOnly: boolean;
  pushedAt: string | null;
};

/** Response of `GET /api/account/git-credentials/:credentialId/repositories`. */
export type HostRepositoryList = {
  /** Most recently pushed first. */
  repositories: HostRepository[];
  /** True when the host has more than ApexBuild fetched; those are added by URL. */
  truncated: boolean;
};

export type CreateGitCredentialInput = {
  name: string;
  host: string;
  /** Default by host: `x-access-token` for github.com, `oauth2` for gitlab.com. */
  username?: string;
  token: string;
};

export type UpdateGitCredentialInput = {
  name?: string;
  /** Tokens only. */
  username?: string;
  /** Tokens only: replaces the token. */
  token?: string;
  /** GitHub App connections only: read the installation from GitHub again. */
  refresh?: boolean;
  /** GitHub App connections only: let push tokens change `.github/workflows`. */
  allowWorkflowChanges?: boolean;
};

/**
 * How the signed-in user reaches a repository: one of their own credentials,
 * checked against the host when it was recorded. Every member records their
 * own, and a run uses its user's.
 */
export type RepositoryAccess = {
  credentialId: string;
  credentialName: string;
  kind: GitCredentialKind;
};

export type Repository = {
  id: string;
  name: string;
  url: string;
  description: string;
  defaultBranch: string;
  /**
   * Added without a credential: anyone can clone it, so members without
   * access of their own still work on it, read-only.
   */
  public: boolean;
  /** Your access to it. Null: you can't push it, nor clone it unless it is public. */
  access: RepositoryAccess | null;
  /**
   * Read-only in this workspace: anyone who can clone it may read it, but no
   * run can push to it, and ApexBuild won't open or merge pull requests,
   * auto-merge or delete its branches.
   */
  readOnly: boolean;
  /**
   * Delete a session's branch on the host once its work is merged. Off by default: the branch is the session's
   * work, and some teams keep it.
   */
  deleteBranchAfterMerge: boolean;
  createdAt: string;
  updatedAt: string;
};

export type CreateRepositoryInput = {
  url: string;
  /** Default: the URL's last path segment without `.git`, lowercased and sanitized. */
  name?: string;
  description?: string;
  /** Default: the branch the host names. */
  defaultBranch?: string;
  /**
   * One of your own credentials, which becomes your access to it. Default:
   * your GitHub connection for the URL's account, else your only token for
   * its host. Null: a public repository, checked without a credential.
   */
  credentialId?: string | null;
  /** Default: off. */
  deleteBranchAfterMerge?: boolean;
  /** Default: off. Agents clone it, never push to it. */
  readOnly?: boolean;
};

/**
 * Body of `PUT /api/workspaces/:id/repositories/:repositoryId/access`: record
 * your access to a repository. Left out, each of your credentials for its
 * host is tried until one can read it.
 */
export type SetRepositoryAccessInput = {
  credentialId?: string;
};

export type UpdateRepositoryInput = {
  name?: string;
  description?: string;
  /** Set the default branch by hand. `refresh` reads it from the host instead. */
  defaultBranch?: string;
  /** Delete a session's branch once its work is merged. */
  deleteBranchAfterMerge?: boolean;
  /** Read-only in this workspace: agents clone it, never push to it. */
  readOnly?: boolean;
  /** Read the default branch from the host again, with your access, and store it. */
  refresh?: boolean;
};

/** The longest commit author name and email (Settings → Git access). */
export const GIT_AUTHOR_NAME_LIMIT = 100;
export const GIT_AUTHOR_EMAIL_LIMIT = 254;
/** The commit email of a user who sets none. */
export const DEFAULT_GIT_AUTHOR_EMAIL = "agents@apexbuild.invalid";

/**
 * The identity of the commits a user's runs make, in every workspace
 * (`GET`/`PUT /api/account/git-author`). An empty name is each agent's own,
 * "<agent name> (ApexBuild)"; an empty email, `DEFAULT_GIT_AUTHOR_EMAIL`.
 */
export type GitAuthor = {
  name: string;
  email: string;
};

/**
 * The longest branch name the API accepts. Names are stored and shown in the
 * UI, and no real branch comes close to this.
 */
export const MAX_BRANCH_NAME_CHARS = 200;

/**
 * Whether `value` can be a branch name: the rules of `git check-ref-format
 * --branch`, without the call to git. The runner still asks git before it
 * creates or checks out a branch; the backend uses this to reject a name that
 * can't work before it stores it.
 */
export function isBranchName(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_BRANCH_NAME_CHARS) {
    return false;
  }
  // ASCII control characters, space, and the punctuation git keeps out of refs.
  if (/[\u0000-\u0020\u007f~^:?*\[\\]/.test(value)) return false;
  if (value.includes("..") || value.includes("@{")) return false;
  // `--branch` refuses HEAD, which it expands; a branch of that name can't exist.
  if (value === "HEAD") return false;
  // A leading dash would read as an option to git.
  if (value.startsWith("-") || value.startsWith("/") || value.endsWith("/") || value.endsWith(".")) {
    return false;
  }
  return value
    .split("/")
    .every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"));
}

/** What an agent sees about a repository: enough to choose and clone it. */
export type RepositoryInfo = {
  name: string;
  description: string;
  url: string;
  defaultBranch: string;
  /** False when the repository is read-only in the workspace, whatever the person's access. */
  canPush: boolean;
  /** The workspace made it read-only: agents clone it, never push it. */
  readOnly: boolean;
  /** This session's branch in it, or null. */
  sessionBranch: string | null;
};

/**
 * A session's pull request, as the panel shows it: opened through the GitHub
 * API from the session's branch. Its state is what
 * GitHub last said; merging re-reads it first.
 */
export type SessionPullRequest = {
  number: number;
  /** `https://github.com/owner/repo/pull/12`. */
  url: string;
  title: string;
  state: "open" | "merged" | "closed";
  /**
   * Whether GitHub can merge it as it is. False means the branches conflict or
   * GitHub blocks it (checks, reviews); null, that it hasn't been read yet.
   */
  mergeable: boolean | null;
  /** A subagent of this session that is resolving its merge conflicts. */
  conflictSubagentId: string | null;
};

/**
 * The state of an automatic merge of a session's work:
 * a chat session's branch into the default branch, when the workspace has
 * it on (Workspace → Repositories), or a subagent's branch into its manager's
 * branch, always. Both are done with the session's user's git access.
 *
 * `pending` and `merging` are the platform's own steps; `merged` and `blocked`
 * are results; `conflict` means a subagent is resolving the conflict, after
 * which the merge is retried automatically.
 */
export type SessionAutoMergeState = "pending" | "merging" | "merged" | "conflict" | "blocked";

/** Who is merging a branch, while one agent holds the merge. */
export type SessionMergeClaim = {
  /** The claiming session, and its title. */
  sessionId: string;
  session: string;
  agent: string;
  /** ISO 8601 */
  since: string;
  /** What it is doing, or why it stopped. */
  note: string | null;
};

/** One repository's automatic merge, as the session header shows it. */
export type SessionAutoMerge = {
  state: SessionAutoMergeState;
  /**
   * The branch it merges into: the repository's default branch for a chat
   * session, the manager's branch for a subagent's.
   */
  into: string;
  /** The merge commit on `into`, when GitHub reported one. */
  sha: string | null;
  /** Why the merge stopped, for `blocked`. */
  error: string | null;
  /** When the state was last written. */
  at: string;
  /** How many conflict fixers have been started for this pushed commit. */
  attempts: number;
  /** A subagent of this session that is resolving the merge conflict, while one runs. */
  conflictSubagentId: string | null;
  /** The agent merging the branch, while one holds the merge. */
  claim: SessionMergeClaim | null;
};

/** One GitHub Actions workflow run on a commit a session pushed. */
export type CiRun = {
  /** The workflow's name. */
  name: string;
  status: "running" | "passed" | "failed";
  /** The run on github.com. */
  url: string;
};

/**
 * What GitHub Actions says about the commit a session pushed, when the
 * workspace waits for it (Workspace → Repositories). `passed` with no runs: no
 * workflow runs on that branch.
 */
export type SessionCi = {
  state: "waiting" | "passed" | "failed";
  /** The commit, always the session's last pushed one. */
  sha: string;
  runs: CiRun[];
  /** Why the workflows can't be read, for a `failed` one that no run explains. */
  error: string | null;
};

/** A repository a session works on, for the session header. */
export type SessionRepository = {
  id: string;
  name: string;
  url: string;
  branch: string;
  baseBranch: string;
  defaultBranch: string;
  /** Read-only in this workspace: agents clone it, never push or merge it. */
  readOnly: boolean;
  /** The last commit the session pushed to `branch`. Null: nothing was pushed. */
  pushedSha: string | null;
  /** Web links, when the host has them (GitHub and GitLab-style hosts). */
  branchUrl: string | null;
  compareUrl: string | null;
  /** The pull request opened from `branch`, when there is one. */
  pullRequest: SessionPullRequest | null;
  /**
   * The automatic merge of `branch`: into `defaultBranch` when the workspace
   * has it on, or into the manager's branch for a subagent's session.
   */
  autoMerge: SessionAutoMerge | null;
  /** GitHub Actions on `pushedSha`, while the workspace waits for it before merging. */
  ci: SessionCi | null;
};

/** Basic-auth credentials for one network operation. */
export type GitAuth = {
  username: string;
  token: string;
};

/** Body of `POST /api/runner/runs/:id/git/access`. */
export type GitAccessRequest = {
  /** Repository name in the run's workspace: one its session's user can reach. */
  repository: string;
  access: "read" | "write";
};

/** Response of `POST /api/runner/runs/:id/git/access`. */
export type GitAccessResponse =
  | {
      ok: true;
      /** `id` names the worker's copy of it, if there is one (docs/runtimes.md §5). */
      repository: { id?: string; name: string; url: string; defaultBranch: string };
      /** Null: a public repository its user has no access of their own to (read only). */
      auth: GitAuth | null;
    }
  /** A problem for the agent: unknown name, no access, no credential to write with, unreadable token. */
  | { ok: false; error: string };

/** Body of `POST /api/runner/runs/:id/git/state`. */
export type GitStateReport = {
  repositories: {
    repository: string;
    branch: string;
    baseBranch: string;
    /** The commit just pushed; null keeps the stored value. */
    pushedSha: string | null;
  }[];
};
