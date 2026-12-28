// What the backend reads from git hosts over HTTP. The server has no git
// binary, so nothing here runs one.
//
// - The repositories a token or a GitHub App's installation can see, read
//   through the host's REST API, so the settings page can offer them instead
//   of asking for a URL. Only github.com has a listing for now; other hosts'
//   repositories are added by URL.
// - A repository's default branch, which is also how a URL and a token are
//   checked before they are saved: GitHub's REST API on github.com, and git's
//   smart HTTP protocol (the request `git ls-remote` makes) on any other host.
//
// No `@/` imports: tests load this file with plain Node.
import type { HostRepository, HostRepositoryList } from "@apex/protocol/git";

const GITHUB_API = "https://api.github.com";
const PAGE_SIZE = 100;
/** 1,000 repositories. More than that, and the picker's search is the wrong tool anyway. */
const MAX_PAGES = 10;
const TIMEOUT_MS = 20_000;
const MESSAGE_LIMIT = 300;
const MAX_REDIRECTS = 5;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
/** Owner and repository names on GitHub. */
const GITHUB_NAME = /^[A-Za-z0-9._-]+$/;
const UPLOAD_PACK_ADVERTISEMENT = "application/x-git-upload-pack-advertisement";
/** Hosts tell git clients from browsers by a `git/` user agent. */
const GIT_USER_AGENT = "git/apexbuild";
/**
 * The service line and the first ref take well under 1 KB; anything longer
 * before them isn't a ref advertisement.
 */
const ADVERTISEMENT_PREFIX_LIMIT = 64 * 1024;
const NOT_A_REPOSITORY =
  "The URL isn't a git repository, or its host doesn't serve git over HTTPS.";

export class HostApiError extends Error {
  /** The status for the app's own API response. */
  readonly status: number;
  /**
   * A reason the caller handles differently. `empty`: the host names no
   * default branch, because the repository is empty or the host doesn't
   * advertise its HEAD.
   */
  readonly code?: "empty";

  constructor(message: string, status: number, code?: "empty") {
    super(message);
    this.name = "HostApiError";
    this.status = status;
    this.code = code;
  }
}

/** Whether `listHostRepositories` supports a credential's host. */
export function canListRepositories(host: string): boolean {
  return host === "github.com";
}

type ListOptions = {
  /** For tests. */
  fetch?: typeof fetch;
  /** Aborts the listing, e.g. when the browser closes the dialog. */
  signal?: AbortSignal;
};

/** One deadline for a whole operation, which the caller's signal can also abort. */
function deadline(signal: AbortSignal | undefined) {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  return { timeout, signal, abort: signal ? AbortSignal.any([signal, timeout]) : timeout };
}

/**
 * A network failure as a `HostApiError`. The caller's own abort is passed
 * through unchanged: nobody is waiting for a message.
 */
function networkError(err: unknown, { timeout, signal }: ReturnType<typeof deadline>, host: string): unknown {
  if (signal?.aborted) return err;
  if (timeout.aborted) return new HostApiError(`${host} didn't answer in time. Try again.`, 504);
  return new HostApiError(`Couldn't reach ${host}. Check the server's network and try again.`, 502);
}

async function send(
  fetchImpl: typeof fetch,
  url: URL,
  init: RequestInit,
  time: ReturnType<typeof deadline>,
  host: string
): Promise<Response> {
  try {
    return await fetchImpl(url, { ...init, signal: time.abort });
  } catch (err) {
    throw networkError(err, time, host);
  }
}

/** Drop a response's body, so its connection is freed now rather than at GC. */
function discard(response: Response) {
  response.body?.cancel().catch(() => {});
}

function gitHubHeaders(token: string | null): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    ...(token && { Authorization: `Bearer ${token}` }),
    "User-Agent": "ApexBuild",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

/** The repositories `token` can see on `host`, most recently pushed first. */
export async function listHostRepositories(
  host: string,
  token: string,
  options: ListOptions = {}
): Promise<HostRepositoryList> {
  if (!canListRepositories(host)) {
    throw new HostApiError(`ApexBuild can't list repositories on ${host}. Add them by URL.`, 400);
  }
  return listGitHubRepositories(token, options);
}

type GitHubRepository = {
  full_name?: unknown;
  html_url?: unknown;
  description?: unknown;
  private?: unknown;
  archived?: unknown;
  pushed_at?: unknown;
  permissions?: { push?: unknown };
};

/**
 * `GET /user/repos`: every repository the token can see. For a fine-grained
 * token that is the repositories it was granted; for a classic token, all of
 * its account's.
 */
function listGitHubRepositories(token: string, options: ListOptions): Promise<HostRepositoryList> {
  return listGitHubPages(
    token,
    "/user/repos",
    { sort: "pushed" },
    (body) => (Array.isArray(body) ? body : null),
    options
  );
}

/**
 * `GET /installation/repositories`: the repositories a GitHub App's
 * installation may use, read with an installation token. The app can push to
 * all of them, so none is read-only.
 */
export async function listInstallationRepositories(
  token: string,
  options: ListOptions = {}
): Promise<HostRepositoryList> {
  const list = await listGitHubPages(
    token,
    "/installation/repositories",
    {},
    (body) =>
      body && typeof body === "object" && Array.isArray((body as { repositories?: unknown }).repositories)
        ? ((body as { repositories: unknown[] }).repositories)
        : null,
    options
  );
  list.repositories.sort((a, b) => (b.pushedAt ?? "").localeCompare(a.pushedAt ?? ""));
  return {
    ...list,
    repositories: list.repositories.map((repository) => ({ ...repository, readOnly: false })),
  };
}

/**
 * Page through a GitHub listing. Pages are requested by number, never by
 * following a `Link` header, so the token is only ever sent to api.github.com.
 */
async function listGitHubPages(
  token: string,
  path: string,
  query: Record<string, string>,
  items: (body: unknown) => unknown[] | null,
  { fetch: fetchImpl = fetch, signal }: ListOptions
): Promise<HostRepositoryList> {
  const time = deadline(signal);
  const repositories: HostRepository[] = [];
  const seen = new Set<string>();

  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = new URL(path, GITHUB_API);
    url.searchParams.set("per_page", String(PAGE_SIZE));
    url.searchParams.set("page", String(page));
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);

    const response = await send(
      fetchImpl,
      url,
      { headers: gitHubHeaders(token), redirect: "error" },
      time,
      "GitHub"
    );

    if (!response.ok) throw await gitHubError(response, "list the repositories");
    const body = items(await response.json().catch(() => null));
    if (!body) {
      throw new HostApiError("GitHub sent a response ApexBuild doesn't understand.", 502);
    }

    for (const item of body as GitHubRepository[]) {
      const repository = toHostRepository(item);
      // Pages can shift while we read them; keep the first copy.
      if (repository && !seen.has(repository.fullName)) {
        seen.add(repository.fullName);
        repositories.push(repository);
      }
    }

    if (body.length < PAGE_SIZE) return { repositories, truncated: false };
    if (page === MAX_PAGES) {
      return { repositories, truncated: /rel="next"/.test(response.headers.get("link") ?? "") };
    }
  }
  return { repositories, truncated: false };
}

function toHostRepository(item: GitHubRepository): HostRepository | null {
  if (!item || typeof item.full_name !== "string" || typeof item.html_url !== "string") return null;
  let url: URL;
  try {
    url = new URL(item.html_url);
  } catch {
    return null;
  }
  // Only offer what the add form accepts: an HTTPS URL on the token's host.
  if (url.protocol !== "https:" || url.host !== "github.com") return null;
  return {
    fullName: item.full_name,
    url: `https://github.com${url.pathname.replace(/\/+$/, "")}`,
    description: typeof item.description === "string" ? item.description : "",
    private: item.private === true,
    archived: item.archived === true,
    readOnly: item.permissions?.push === false,
    pushedAt: typeof item.pushed_at === "string" ? item.pushed_at : null,
  };
}

/** `action` completes "GitHub refused to …". */
async function gitHubError(response: Response, action: string): Promise<HostApiError> {
  const body = (await response.json().catch(() => null)) as { message?: unknown } | null;
  const raw = typeof body?.message === "string" ? body.message.trim() : "";
  const message = raw.length > MESSAGE_LIMIT ? `${raw.slice(0, MESSAGE_LIMIT)}…` : raw;

  if (response.status === 401) {
    return new HostApiError("GitHub rejected the token. It may have expired or been revoked.", 422);
  }
  const rateLimited =
    response.status === 429 ||
    (response.status === 403 &&
      (response.headers.get("x-ratelimit-remaining") === "0" || /rate limit/i.test(message)));
  if (rateLimited) {
    const reset = Number(response.headers.get("x-ratelimit-reset"));
    const minutes = Number.isFinite(reset) && reset > 0 ? Math.ceil((reset * 1000 - Date.now()) / 60_000) : 0;
    const when = minutes > 1 ? ` in ${minutes} minutes` : minutes === 1 ? " in a minute" : " later";
    return new HostApiError(`GitHub's rate limit for this token is used up. Try again${when}.`, 429);
  }
  if (response.status === 403) {
    return new HostApiError(
      message ? `GitHub refused to ${action}: ${message}` : `GitHub refused to ${action}.`,
      422
    );
  }
  if (response.status >= 500) {
    return new HostApiError("GitHub is having trouble. Try again in a moment.", 502);
  }
  return new HostApiError(
    `GitHub answered ${response.status}${message ? `: ${message}` : "."}`,
    502
  );
}

/** A token to send a host: HTTP Basic for git, Bearer for GitHub's API. */
export type HostAuth = { username: string; token: string };

/**
 * A repository's default branch, read without a git binary: through GitHub's
 * REST API on github.com, and through git's smart HTTP protocol on any other
 * host. Reading it proves the URL and the token work. Throws `HostApiError`,
 * with `code: "empty"` when the repository has no branch yet.
 *
 * `url` is a normalized repository URL (`parseRepositoryUrl`).
 */
export async function readDefaultBranch(
  url: string,
  auth: HostAuth | null,
  options: ListOptions = {}
): Promise<string> {
  const repository = new URL(url);
  if (repository.host.toLowerCase() !== "github.com") {
    return smartHttpDefaultBranch(repository, auth, options);
  }
  try {
    return await gitHubDefaultBranch(repository, auth?.token ?? null, options);
  } catch (err) {
    // Without a token, GitHub's API allows 60 requests an hour per server
    // address, which a shared cloud address can use up. Git's endpoint has
    // no such limit.
    if (!auth && err instanceof HostApiError && err.status === 429) {
      return smartHttpDefaultBranch(repository, null, options);
    }
    throw err;
  }
}

/** `GET /repos/{owner}/{repo}`: works with any token that can see the repository. */
async function gitHubDefaultBranch(
  repository: URL,
  token: string | null,
  { fetch: fetchImpl = fetch, signal }: ListOptions
): Promise<string> {
  const segments = repository.pathname.split("/").filter(Boolean);
  const [owner, name] = [segments[0], segments[1]?.replace(/\.git$/i, "")];
  const valid = (part: string | undefined) =>
    !!part && GITHUB_NAME.test(part) && part !== "." && part !== "..";
  if (segments.length !== 2 || !valid(owner) || !valid(name)) {
    throw new HostApiError("A GitHub repository URL looks like https://github.com/acme/web.", 400);
  }

  const time = deadline(signal);
  let target = new URL(`/repos/${owner}/${name}`, GITHUB_API);
  for (let hop = 0; ; hop++) {
    const response = await send(
      fetchImpl,
      target,
      { headers: gitHubHeaders(token), redirect: "manual" },
      time,
      "GitHub"
    );
    if (REDIRECTS.has(response.status) && hop < MAX_REDIRECTS) {
      // A renamed or transferred repository. Follow it only within the API,
      // so the token is only ever sent to api.github.com.
      const next = redirectTarget(response, target);
      if (next?.origin === GITHUB_API) {
        discard(response);
        target = next;
        continue;
      }
    }
    if (response.status === 404) {
      discard(response);
      throw new HostApiError(notFound(token !== null), 422);
    }
    if (!response.ok) throw await gitHubError(response, "read the repository");
    const body = (await response.json().catch(() => null)) as { default_branch?: unknown } | null;
    if (typeof body?.default_branch === "string" && body.default_branch) return body.default_branch;
    throw new HostApiError("GitHub sent a response ApexBuild doesn't understand.", 502);
  }
}

/**
 * `GET <url>/info/refs?service=git-upload-pack`, the first request of a
 * clone or `git ls-remote`. The first ref line names the default branch in
 * its `symref=HEAD:refs/heads/<branch>` capability. Only the start of the
 * advertisement is read: a large repository lists thousands of refs.
 */
async function smartHttpDefaultBranch(
  repository: URL,
  auth: HostAuth | null,
  { fetch: fetchImpl = fetch, signal }: ListOptions
): Promise<string> {
  const host = repository.host;
  const time = deadline(signal);
  let target = new URL(`${repository.origin}${repository.pathname.replace(/\/+$/, "")}/info/refs`);
  target.searchParams.set("service", "git-upload-pack");

  for (let hop = 0; ; hop++) {
    const headers: Record<string, string> = {
      Accept: `${UPLOAD_PACK_ADVERTISEMENT}, */*;q=0.1`,
      "User-Agent": GIT_USER_AGENT,
    };
    // Like the runner's header, the token is scoped to the repository's origin.
    if (auth && target.origin === repository.origin) {
      headers.Authorization = `Basic ${Buffer.from(`${auth.username}:${auth.token}`, "utf8").toString("base64")}`;
    }
    const response = await send(fetchImpl, target, { headers, redirect: "manual" }, time, host);

    if (REDIRECTS.has(response.status)) {
      // Hosts move repositories and add `.git`; git follows these too.
      const next = hop < MAX_REDIRECTS ? redirectTarget(response, target) : null;
      discard(response);
      if (!next || next.protocol !== repository.protocol) {
        throw new HostApiError(`${host} redirected the request somewhere ApexBuild won't follow.`, 422);
      }
      if (!next.searchParams.has("service")) next.searchParams.set("service", "git-upload-pack");
      target = next;
      continue;
    }
    if (!response.ok) {
      discard(response);
      if (response.status === 401 || response.status === 403) {
        throw new HostApiError(auth ? "Authentication failed." : notFound(false), 422);
      }
      if (response.status === 404) throw new HostApiError(notFound(auth !== null), 422);
      if (response.status === 429) {
        throw new HostApiError(`${host} is limiting requests. Try again later.`, 429);
      }
      if (response.status >= 500) {
        throw new HostApiError(`${host} is having trouble. Try again in a moment.`, 502);
      }
      throw new HostApiError(`${host} answered ${response.status}.`, 502);
    }

    const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (type !== UPLOAD_PACK_ADVERTISEMENT) {
      discard(response);
      throw new HostApiError(NOT_A_REPOSITORY, 422);
    }
    let branch: string | null;
    try {
      branch = await readAdvertisedHead(response.body);
    } catch (err) {
      throw err instanceof HostApiError ? err : networkError(err, time, host);
    }
    if (!branch) {
      throw new HostApiError("The repository has no default branch yet. It may be empty.", 422, "empty");
    }
    return branch;
  }
}

function notFound(withToken: boolean): string {
  return withToken
    ? "The repository wasn't found, or the token can't see it."
    : "The repository wasn't found, or it's private and needs an access token.";
}

function redirectTarget(response: Response, from: URL): URL | null {
  const location = response.headers.get("location");
  if (!location) return null;
  try {
    return new URL(location, from);
  } catch {
    return null;
  }
}

async function readAdvertisedHead(body: ReadableStream<Uint8Array> | null): Promise<string | null> {
  if (!body) return null;
  const reader = body.getReader();
  let data = Buffer.alloc(0);
  try {
    for (;;) {
      const head = advertisedHead(data);
      if (head !== undefined) return head;
      if (data.length > ADVERTISEMENT_PREFIX_LIMIT) throw new HostApiError(NOT_A_REPOSITORY, 422);
      const { done, value } = await reader.read();
      if (done) return null;
      data = Buffer.concat([data, value]);
    }
  } finally {
    // Stop downloading the rest of the refs.
    reader.cancel().catch(() => {});
  }
}

/**
 * The default branch at the start of a smart HTTP ref advertisement
 * (protocol v0, which is what a host sends a client that doesn't ask for v2):
 *
 *     001e# service=git-upload-pack\n
 *     0000
 *     00a1<oid> HEAD\0<capabilities, with symref=HEAD:refs/heads/main>\n
 *     ...
 *
 * Undefined while `data` doesn't hold the first ref line yet; null when that
 * line names no branch (a detached HEAD, or a host too old to say).
 */
export function advertisedHead(data: Uint8Array): string | null | undefined {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  let offset = 0;
  while (offset + 4 <= bytes.length) {
    const prefix = bytes.toString("latin1", offset, offset + 4);
    if (!/^[0-9a-f]{4}$/i.test(prefix)) throw new HostApiError(NOT_A_REPOSITORY, 422);
    const size = Number.parseInt(prefix, 16);
    if (size === 0) {
      // A flush ends the `# service=` section (and, with no refs, the list).
      offset += 4;
      continue;
    }
    if (size < 4) throw new HostApiError(NOT_A_REPOSITORY, 422);
    if (offset + size > bytes.length) return undefined;
    const line = bytes.toString("utf8", offset + 4, offset + size).replace(/\n$/, "");
    offset += size;
    if (line.startsWith("# service=")) continue;
    if (line.startsWith("ERR ")) {
      const message = line.slice(4).trim();
      throw new HostApiError(
        `The host refused: ${message.length > MESSAGE_LIMIT ? `${message.slice(0, MESSAGE_LIMIT)}…` : message}`,
        422
      );
    }
    const nul = line.indexOf("\0");
    const capabilities = nul >= 0 ? line.slice(nul + 1).split(" ") : [];
    const symref = capabilities.find((c) => c.startsWith("symref=HEAD:refs/heads/"));
    return symref?.slice("symref=HEAD:refs/heads/".length) || null;
  }
  return undefined;
}
