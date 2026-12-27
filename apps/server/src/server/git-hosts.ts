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
const GIT_USER_AGENT = "git/apexagent";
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

// ---------------------------------------------------------------------------
// Branches: `git ls-remote --heads` over HTTP
// ---------------------------------------------------------------------------

/** One branch a host advertises, at its tip. */
export type HostBranch = { name: string; sha: string };

const UPLOAD_PACK_REQUEST = "application/x-git-upload-pack-request";
const UPLOAD_PACK_RESULT = "application/x-git-upload-pack-result";
/**
 * The most of a ref listing read. Protocol v2 lists only branches, so this
 * is far beyond any repository; protocol v0 lists every ref (tags, and on
 * some hosts pull request refs), so a huge repository can reach it.
 */
const MAX_REF_LISTING_BYTES = 16 * 1024 * 1024;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const HEADS = "refs/heads/";
/** pkt-line control packets: flush, delimiter, response end. */
const FLUSH = 0;
const DELIM = 1;
const RESPONSE_END = 2;
type PktLine = string | typeof FLUSH | typeof DELIM | typeof RESPONSE_END;

/**
 * A repository's branches with their tips, read the way `git ls-remote
 * --heads` does, over git's smart HTTP protocol on every host (github.com
 * too: its git endpoint has no API rate limit, and the token a clone uses
 * works there). Protocol v2's `ls-refs` when the host speaks it, so only
 * branches come back; protocol v0's full ref advertisement otherwise. In the
 * host's order, which is by name.
 *
 * `branch` narrows the listing to that one branch: an empty list when the
 * host doesn't have it. `url` is a normalized repository URL. Throws
 * `HostApiError`.
 */
export async function listBranches(
  url: string,
  auth: HostAuth | null,
  { fetch: fetchImpl = fetch, signal, branch }: ListOptions & { branch?: string } = {}
): Promise<HostBranch[]> {
  const repository = new URL(url);
  const host = repository.host;
  const time = deadline(signal);
  const headers = (target: URL, extra: Record<string, string>) => {
    const out: Record<string, string> = { "User-Agent": GIT_USER_AGENT, "Git-Protocol": "version=2", ...extra };
    // Like the runner's header, the token is scoped to the repository's origin.
    if (auth && target.origin === repository.origin) {
      out.Authorization = `Basic ${Buffer.from(`${auth.username}:${auth.token}`, "utf8").toString("base64")}`;
    }
    return out;
  };
  const prefix = branch === undefined ? HEADS : `${HEADS}${branch}`;
  const keep = (refs: HostBranch[]) =>
    branch === undefined ? refs : refs.filter((ref) => ref.name === branch);

  let target = new URL(`${repository.origin}${repository.pathname.replace(/\/+$/, "")}/info/refs`);
  target.searchParams.set("service", "git-upload-pack");
  for (let hop = 0; ; hop++) {
    const response = await send(
      fetchImpl,
      target,
      { headers: headers(target, { Accept: `${UPLOAD_PACK_ADVERTISEMENT}, */*;q=0.1` }), redirect: "manual" },
      time,
      host
    );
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
      throw gitHttpError(response.status, auth, host);
    }
    const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (type !== UPLOAD_PACK_ADVERTISEMENT) {
      discard(response);
      throw new HostApiError(NOT_A_REPOSITORY, 422);
    }
    let lines = pktLines(await readLimited(response.body, time, host));
    // Smart HTTP puts `# service=git-upload-pack` and a flush first.
    const service = lines[0];
    if (typeof service === "string" && service.startsWith("# service=")) {
      lines = lines.slice(lines[1] === FLUSH ? 2 : 1);
    }
    if (lines[0] !== "version 2") return keep(advertisedBranches(lines));
    if (!lines.some((line) => typeof line === "string" && /^ls-refs(=|$)/.test(line))) {
      throw new HostApiError(`${host} speaks git protocol v2 without ls-refs.`, 502);
    }

    // Protocol v2: one `ls-refs` command, for branches only.
    const command = new URL(target);
    command.search = "";
    command.pathname = command.pathname.replace(/\/info\/refs$/, "/git-upload-pack");
    const body = Buffer.concat([
      pkt("command=ls-refs\n"),
      pkt(`agent=${GIT_USER_AGENT}\n`),
      Buffer.from("0001"),
      pkt(`ref-prefix ${prefix}\n`),
      Buffer.from("0000"),
    ]);
    const result = await send(
      fetchImpl,
      command,
      {
        method: "POST",
        headers: headers(command, { "Content-Type": UPLOAD_PACK_REQUEST, Accept: UPLOAD_PACK_RESULT }),
        body,
        redirect: "manual",
      },
      time,
      host
    );
    if (!result.ok) {
      discard(result);
      throw gitHttpError(result.status, auth, host);
    }
    return keep(listedBranches(pktLines(await readLimited(result.body, time, host))));
  }
}

/** An HTTP error from a git endpoint, as `HostApiError`. */
function gitHttpError(status: number, auth: HostAuth | null, host: string): HostApiError {
  if (status === 401 || status === 403) {
    return new HostApiError(auth ? "Authentication failed." : notFound(false), 422);
  }
  if (status === 404) return new HostApiError(notFound(auth !== null), 422);
  if (status === 429) return new HostApiError(`${host} is limiting requests. Try again later.`, 429);
  if (status >= 500) return new HostApiError(`${host} is having trouble. Try again in a moment.`, 502);
  return new HostApiError(`${host} answered ${status}.`, 502);
}

/** One pkt-line: its length in four hex digits (itself included), then the data. */
function pkt(data: string): Buffer {
  const bytes = Buffer.from(data, "utf8");
  return Buffer.concat([Buffer.from((bytes.length + 4).toString(16).padStart(4, "0")), bytes]);
}

/** A response body, whole, up to `MAX_REF_LISTING_BYTES`. */
async function readLimited(
  body: ReadableStream<Uint8Array> | null,
  time: ReturnType<typeof deadline>,
  host: string
): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > MAX_REF_LISTING_BYTES) {
        throw new HostApiError(`${host} lists more refs than ApexBuild reads.`, 502);
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } catch (err) {
    throw err instanceof HostApiError ? err : networkError(err, time, host);
  } finally {
    reader.cancel().catch(() => {});
  }
}

/**
 * Split a pkt-line stream: data lines (without their newline) and the
 * control packets. A host's `ERR` line becomes the error it is.
 */
export function pktLines(data: Uint8Array): PktLine[] {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const lines: PktLine[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const prefix = bytes.toString("latin1", offset, offset + 4);
    if (prefix.length < 4 || !/^[0-9a-f]{4}$/i.test(prefix)) throw new HostApiError(NOT_A_REPOSITORY, 422);
    const size = Number.parseInt(prefix, 16);
    if (size === FLUSH || size === DELIM || size === RESPONSE_END) {
      lines.push(size);
      offset += 4;
      continue;
    }
    if (size < 4 || offset + size > bytes.length) throw new HostApiError(NOT_A_REPOSITORY, 422);
    const line = bytes.toString("utf8", offset + 4, offset + size).replace(/\n$/, "");
    offset += size;
    if (line.startsWith("ERR ")) {
      const message = line.slice(4).trim();
      throw new HostApiError(
        `The host refused: ${message.length > MESSAGE_LIMIT ? `${message.slice(0, MESSAGE_LIMIT)}…` : message}`,
        422
      );
    }
    lines.push(line);
  }
  return lines;
}

/**
 * The branches of a protocol v0 advertisement, after its `# service=`
 * header: `<oid> <ref>\0<capabilities>` first, then `<oid> <ref>`, up to a
 * flush. An empty repository advertises only `capabilities^{}`.
 */
export function advertisedBranches(lines: PktLine[]): HostBranch[] {
  const branches: HostBranch[] = [];
  for (const line of lines) {
    if (typeof line !== "string") break;
    const nul = line.indexOf("\0");
    branches.push(...listedBranches([nul >= 0 ? line.slice(0, nul) : line]));
  }
  return branches;
}

/**
 * The branches of an `ls-refs` answer (protocol v2): `<oid> <ref>`, then
 * attributes such as `symref-target:…`, up to a flush. Other refs, peeled
 * tags and malformed lines are skipped.
 */
export function listedBranches(lines: PktLine[]): HostBranch[] {
  const branches: HostBranch[] = [];
  for (const line of lines) {
    if (typeof line !== "string") break;
    const [sha, ref] = line.split(" ");
    if (!sha || !ref || !OBJECT_ID.test(sha) || !ref.startsWith(HEADS) || ref.endsWith("^{}")) continue;
    const name = ref.slice(HEADS.length);
    if (name) branches.push({ name, sha });
  }
  return branches;
}

// ---------------------------------------------------------------------------
// Reading one file at a commit (for .apex/deploy.yaml and .apex/build.yaml)
// ---------------------------------------------------------------------------

/** The largest config file read over a host's API. */
const MAX_REPOSITORY_FILE_BYTES = 256 * 1024;

export type RepositoryFileResult =
  | { status: "found"; text: string }
  | { status: "missing" }
  | { status: "unavailable"; reason: string };

type FileAttempt =
  | { status: "found"; text: string }
  | { status: "missing" }
  | { status: "unsupported"; reason: string }
  | { status: "error"; reason: string };

/** Read a response body as UTF-8 text, up to `limit` bytes; too big means null. */
async function readTextLimited(
  response: Response,
  limit: number,
  time: ReturnType<typeof deadline>,
  host: string
): Promise<string | null> {
  const body = response.body;
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size).toString("utf8");
      size += value.byteLength;
      if (size > limit) {
        reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } catch (err) {
    throw err instanceof HostApiError ? err : networkError(err, time, host);
  }
}

function repositorySegments(repository: URL): { projectPath: string; owner: string; repo: string } | null {
  const projectPath = repository.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  const segments = projectPath.split("/").filter(Boolean);
  if (segments.length < 2) return null;
  return { projectPath, owner: segments[0], repo: segments.slice(1).join("/") };
}

const encodePath = (filePath: string) => filePath.split("/").map(encodeURIComponent).join("/");

async function attemptGitHub(
  repository: URL,
  ref: string,
  filePath: string,
  auth: HostAuth | null,
  fetchImpl: typeof fetch,
  time: ReturnType<typeof deadline>
): Promise<FileAttempt> {
  const names = repositorySegments(repository);
  if (!names || names.repo.includes("/")) {
    return { status: "unsupported", reason: "it isn't a github.com owner/repository URL." };
  }
  const url = new URL(
    `/repos/${encodeURIComponent(names.owner)}/${encodeURIComponent(names.repo)}/contents/${encodePath(filePath)}`,
    GITHUB_API
  );
  url.searchParams.set("ref", ref);
  const response = await send(
    fetchImpl,
    url,
    {
      headers: {
        Accept: "application/vnd.github.raw+json",
        "User-Agent": "ApexBuild",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(auth && { Authorization: `Bearer ${auth.token}` }),
      },
    },
    time,
    "GitHub"
  );
  if (response.status === 404) {
    discard(response);
    return { status: "missing" };
  }
  if (!response.ok) {
    try {
      const err = await gitHubError(response, `read ${filePath}`);
      return { status: "error", reason: err.message };
    } catch (err) {
      return { status: "error", reason: err instanceof Error ? err.message : "GitHub refused the request." };
    }
  }
  const text = await readTextLimited(response, MAX_REPOSITORY_FILE_BYTES, time, "GitHub");
  if (text === null) return { status: "error", reason: `${filePath} is larger than 256 KB.` };
  return { status: "found", text };
}

async function attemptGitLab(
  repository: URL,
  ref: string,
  filePath: string,
  auth: HostAuth | null,
  fetchImpl: typeof fetch,
  time: ReturnType<typeof deadline>
): Promise<FileAttempt> {
  const names = repositorySegments(repository);
  if (!names) return { status: "unsupported", reason: "the repository URL has no project path." };
  const url = new URL(
    `${repository.origin}/api/v4/projects/${encodeURIComponent(names.projectPath)}/repository/files/${encodeURIComponent(filePath)}/raw`
  );
  url.searchParams.set("ref", ref);
  const response = await send(
    fetchImpl,
    url,
    { headers: { ...(auth && { "PRIVATE-TOKEN": auth.token }), Accept: "*/*" } },
    time,
    repository.host
  );
  if (response.status === 200) {
    const text = await readTextLimited(response, MAX_REPOSITORY_FILE_BYTES, time, repository.host);
    if (text === null) return { status: "error", reason: `${filePath} is larger than 256 KB.` };
    return { status: "found", text };
  }
  const type = response.headers.get("content-type")?.toLowerCase() ?? "";
  const snippet = (await readTextLimited(response, 4096, time, repository.host).catch(() => "")) ?? "";
  if (response.status === 404) {
    if (type.includes("text/html")) return { status: "unsupported", reason: `${repository.host} has no GitLab API.` };
    if (/file not found|project not found|404/i.test(snippet) || !snippet) return { status: "missing" };
    return { status: "unsupported", reason: `${repository.host} has no GitLab API.` };
  }
  if (response.status === 429) {
    return { status: "error", reason: `${repository.host} is limiting requests. Try again later.` };
  }
  return { status: "error", reason: `${repository.host} answered ${response.status} reading ${filePath}.` };
}

async function attemptGitea(
  repository: URL,
  ref: string,
  filePath: string,
  auth: HostAuth | null,
  fetchImpl: typeof fetch,
  time: ReturnType<typeof deadline>
): Promise<FileAttempt> {
  const names = repositorySegments(repository);
  if (!names || names.repo.includes("/")) {
    return { status: "unsupported", reason: "the repository URL has no owner/repository path." };
  }
  const url = new URL(
    `${repository.origin}/api/v1/repos/${encodeURIComponent(names.owner)}/${encodeURIComponent(names.repo)}/raw/${encodePath(filePath)}`
  );
  url.searchParams.set("ref", ref);
  const response = await send(
    fetchImpl,
    url,
    {
      headers: {
        ...(auth && { Authorization: `token ${auth.token}` }),
        Accept: "*/*",
      },
    },
    time,
    repository.host
  );
  if (response.status === 200) {
    const text = await readTextLimited(response, MAX_REPOSITORY_FILE_BYTES, time, repository.host);
    if (text === null) return { status: "error", reason: `${filePath} is larger than 256 KB.` };
    return { status: "found", text };
  }
  const type = response.headers.get("content-type")?.toLowerCase() ?? "";
  discard(response);
  if (response.status === 404) {
    if (type.includes("text/html")) return { status: "unsupported", reason: `${repository.host} has no Gitea API.` };
    return { status: "missing" };
  }
  if (response.status === 429) {
    return { status: "error", reason: `${repository.host} is limiting requests. Try again later.` };
  }
  return { status: "error", reason: `${repository.host} answered ${response.status} reading ${filePath}.` };
}

async function attemptBitbucket(
  repository: URL,
  ref: string,
  filePath: string,
  auth: HostAuth | null,
  fetchImpl: typeof fetch,
  time: ReturnType<typeof deadline>
): Promise<FileAttempt> {
  const names = repositorySegments(repository);
  if (!names || names.repo.includes("/")) {
    return { status: "unsupported", reason: "it isn't a bitbucket.org workspace/repository URL." };
  }
  const url = new URL(
    `https://api.bitbucket.org/2.0/repositories/${encodeURIComponent(names.owner)}/${encodeURIComponent(names.repo)}/src/${encodeURIComponent(ref)}/${encodePath(filePath)}`
  );
  const response = await send(
    fetchImpl,
    url,
    {
      headers: {
        ...(auth && {
          Authorization: `Basic ${Buffer.from(`${auth.username}:${auth.token}`, "utf8").toString("base64")}`,
        }),
        Accept: "*/*",
      },
    },
    time,
    "Bitbucket"
  );
  if (response.status === 200) {
    const text = await readTextLimited(response, MAX_REPOSITORY_FILE_BYTES, time, "Bitbucket");
    if (text === null) return { status: "error", reason: `${filePath} is larger than 256 KB.` };
    return { status: "found", text };
  }
  discard(response);
  if (response.status === 404) return { status: "missing" };
  if (response.status === 429) return { status: "error", reason: "Bitbucket is limiting requests. Try again later." };
  return { status: "error", reason: `Bitbucket answered ${response.status} reading ${filePath}.` };
}

/**
 * Read one text file (`filePath`, relative to the repository root) at `ref`
 * (a commit sha or branch) from a repository's host, over its REST API:
 * GitHub, GitLab, Gitea/Forgejo (and Gitea-compatible hosts) and Bitbucket.
 * No git binary is involved. `unavailable` says why the host couldn't answer;
 * a missing file or ref is `missing`.
 */
export async function readRepositoryFile(
  url: string,
  ref: string,
  filePath: string,
  auth: HostAuth | null,
  options: ListOptions = {}
): Promise<RepositoryFileResult> {
  const repository = new URL(url);
  const hostname = repository.hostname.toLowerCase();
  const fetchImpl = options.fetch ?? fetch;
  const time = deadline(options.signal);
  const attempts: (() => Promise<FileAttempt>)[] = [];
  if (hostname === "github.com") {
    attempts.push(() => attemptGitHub(repository, ref, filePath, auth, fetchImpl, time));
  } else if (hostname === "bitbucket.org") {
    attempts.push(() => attemptBitbucket(repository, ref, filePath, auth, fetchImpl, time));
  } else if (hostname.includes("gitlab")) {
    attempts.push(() => attemptGitLab(repository, ref, filePath, auth, fetchImpl, time));
  } else {
    attempts.push(() => attemptGitea(repository, ref, filePath, auth, fetchImpl, time));
    attempts.push(() => attemptGitLab(repository, ref, filePath, auth, fetchImpl, time));
  }
  let firstMissing = false;
  let errorReason: string | undefined;
  let unsupportedReason: string | undefined;
  for (const attempt of attempts) {
    let result: FileAttempt;
    try {
      result = await attempt();
    } catch (err) {
      const message =
        err instanceof HostApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : "the host couldn't be reached";
      errorReason ??= message;
      continue;
    }
    if (result.status === "found") return { status: "found", text: result.text };
    if (result.status === "missing") firstMissing = true;
    else if (result.status === "error") errorReason ??= result.reason;
    else unsupportedReason ??= result.reason;
  }
  if (firstMissing) return { status: "missing" };
  return {
    status: "unavailable",
    reason:
      errorReason ??
      unsupportedReason ??
      `ApexBuild can't read files from ${repository.host} through its API.`,
  };
}
