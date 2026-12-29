// The generic GitHub API call behind the director's `github_api` tool: which paths it accepts and what they address,
// which calls change GitHub in a way the user must confirm first, the
// permissions a director's token carries, and the request itself.
//
// No database and no `@/` or relative imports (only the protocol package):
// tests load this file with plain Node and a fake `fetch`. The token only
// ever goes to api.github.com.
import { createHash, randomInt } from "node:crypto";

import {
  CONFIRMATION_CODE_ALPHABET,
  CONFIRMATION_CODE_LENGTH,
  confirmedCodes,
  normalizeConfirmationCode,
} from "@apex/protocol/director";

const GITHUB_API = "https://api.github.com";
const TIMEOUT_MS = 20_000;
/** At most this much of a response is read. */
export const MAX_RESPONSE_BYTES = 2_000_000;
/** The end of a job log a call returns. */
export const LOG_TAIL_CHARS = 40_000;
/** The largest JSON body a call sends (a file through the contents API, base64). */
export const MAX_REQUEST_BODY_CHARS = 1_000_000;
/** How many redirects on api.github.com are followed (a renamed repository). */
const MAX_API_REDIRECTS = 3;

/** A GitHub account name: letters, digits and single dashes, at most 39 characters. */
const ACCOUNT_NAME = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/i;
/** A repository name as GitHub allows it. */
const REPOSITORY_NAME = /^[A-Za-z0-9._-]{1,100}$/;

export class GitHubApiError extends Error {
  /** 400: the request is refused before GitHub sees it; 502/504: GitHub couldn't be reached. */
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "GitHubApiError";
    this.status = status;
  }
}

export type GitHubApiMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

/** What a path addresses, which decides the connection and the token's repositories. */
export type GitHubApiTarget =
  /** `/repos/{owner}/{repo}/...`. `rest`: the segments after the repository, decoded. */
  | { kind: "repository"; owner: string; repo: string; rest: string[] }
  /** `/orgs/{org}/...` or `/users/{user}/...`. */
  | { kind: "account"; owner: string }
  | { kind: "graphql" }
  /** `/search/...`, `/installation/repositories`, `/repositories/{id}`, `/rate_limit`... */
  | { kind: "other" };

export type GitHubApiPath = {
  /** Path and query, as sent: `/repos/acme/web/issues?state=open`. */
  path: string;
  /** The decoded segments of the path. */
  segments: string[];
  target: GitHubApiTarget;
};

// ---------------------------------------------------------------------------
// Paths

/**
 * A path relative to api.github.com, checked: an absolute URL must be on
 * api.github.com, and no segment may be `.` or `..` (even percent-encoded),
 * so the request can't leave the endpoint it names. Throws `GitHubApiError`.
 */
export function parseGitHubApiPath(input: string): GitHubApiPath {
  let raw = input.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new GitHubApiError(`${raw.slice(0, 200)} isn't a GitHub API path.`);
    }
    if (url.origin !== GITHUB_API || url.username || url.password) {
      throw new GitHubApiError(
        `github_api only calls ${GITHUB_API}. Give the path relative to it, e.g. /repos/acme/web/issues.`
      );
    }
    raw = `${url.pathname}${url.search}`;
  }
  if (!raw.startsWith("/")) raw = `/${raw}`;
  if (/[\u0000- \u007f\\#]/.test(raw)) {
    throw new GitHubApiError(
      "The path has a character GitHub's paths don't: no spaces, backslashes or #. Percent-encode it."
    );
  }
  const query = raw.indexOf("?");
  let pathname = query === -1 ? raw : raw.slice(0, query);
  const search = query === -1 ? "" : raw.slice(query);
  if (pathname.length > 1) pathname = pathname.replace(/\/$/, "");
  const parts = pathname === "/" ? [] : pathname.slice(1).split("/");
  const segments: string[] = [];
  for (const part of parts) {
    if (!part) throw new GitHubApiError("The path has an empty segment (//).");
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      throw new GitHubApiError(`The path segment ${part.slice(0, 100)} isn't valid percent-encoding.`);
    }
    if (decoded.split(/[/\\]/).some((piece) => piece === "." || piece === "..")) {
      throw new GitHubApiError("The path may not contain . or .. segments.");
    }
    segments.push(decoded);
  }
  if (!segments.length) throw new GitHubApiError("Name an endpoint, e.g. /repos/acme/web/issues.");

  // The URL parser is what fetch uses: it must keep every segment (it would
  // resolve a dot segment it recognizes, so this is belt and braces). It also
  // percent-encodes what needs it, which becomes the path sent.
  const url = new URL(`${pathname}${search}`, GITHUB_API);
  if (url.origin !== GITHUB_API || url.pathname.slice(1).split("/").length !== parts.length) {
    throw new GitHubApiError("The path can't be sent as it is. Percent-encode its special characters.");
  }
  return { path: `${url.pathname}${url.search}`, segments, target: targetOf(segments) };
}

function targetOf(segments: string[]): GitHubApiTarget {
  const [first, owner, repo] = segments;
  if (first === "repos") {
    if (!owner || !repo) throw new GitHubApiError("A /repos path names the owner and the repository: /repos/acme/web.");
    if (!ACCOUNT_NAME.test(owner) || !REPOSITORY_NAME.test(repo)) {
      throw new GitHubApiError(`${owner}/${repo} isn't a GitHub repository name.`);
    }
    return { kind: "repository", owner, repo, rest: segments.slice(3) };
  }
  if ((first === "orgs" || first === "users") && owner) {
    if (!ACCOUNT_NAME.test(owner)) throw new GitHubApiError(`${owner} isn't a GitHub account name.`);
    return { kind: "account", owner };
  }
  if (first === "graphql" && segments.length === 1) return { kind: "graphql" };
  return { kind: "other" };
}

/**
 * Calls `github_api` never makes, whoever asks: ones that act as the app
 * itself (its JWT, which agents never get), and revoking the installation
 * token ApexBuild's own git operations share. Null when the call may go.
 */
export function refusedCall(parsed: GitHubApiPath): string | null {
  const [first, second] = parsed.segments;
  if (first === "app" || first === "app-manifests") {
    return "Endpoints under /app act as the GitHub App itself, with its private key, which agents never use. A server admin manages the app in Server settings → GitHub App.";
  }
  if (first === "installation" && second === "token") {
    return "github_api doesn't revoke ApexBuild's own installation tokens: git operations share them.";
  }
  if (parsed.target.kind === "repository" && parsed.target.rest[0] === "installation") {
    return "The repository's installation is read with the app's own key, which agents never use. list_github_connections shows the connection.";
  }
  return null;
}

/**
 * What a plain member may write in a repository through their own access
 * token: its content and its conversations. Everything else counts as the
 * repository's settings, which stay with workspace admins
 * (`directorPermissions` leaves `administration` out of an app's token).
 */
const MEMBER_TOKEN_WRITES = new Set([
  "issues",
  "pulls",
  "labels",
  "milestones",
  "comments",
  "commits",
  "contents",
  "git",
  "merges",
  "merge-upstream",
  "statuses",
  "releases",
  "deployments",
  "dispatches",
]);
const MEMBER_TOKEN_ACTIONS = new Set(["runs", "jobs", "workflows", "artifacts", "caches"]);

/**
 * Why a call may not go out with a person's own access token, or null. GitHub
 * narrows an app's token to repositories and permissions; it does nothing of
 * the kind for theirs, which reaches all they gave it. So these limits are
 * ApexBuild's alone: one repository (the caller checks it is the workspace's),
 * nothing written to a read-only one, no other repository made from it, and
 * no settings for a plain member.
 */
export function refusedTokenCall(
  method: GitHubApiMethod,
  parsed: GitHubApiPath,
  options: { admin: boolean; readOnly: boolean }
): string | null {
  const target = parsed.target;
  if (target.kind !== "repository") {
    return "With an access token github_api only calls paths under /repos/{owner}/{repo}.";
  }
  if (method === "GET") return null;
  const name = `${target.owner}/${target.repo}`;
  if (options.readOnly) {
    return `${name} is read-only in this workspace, so github_api only reads it. A workspace admin can turn that off in Workspace → Repositories.`;
  }
  const [area, id] = target.rest;
  if (area === "forks" || area === "generate") {
    return `This makes another repository from ${name}, and with an access token github_api only works on the workspace's own.`;
  }
  const settings = area === "actions" ? !MEMBER_TOKEN_ACTIONS.has(id) : !MEMBER_TOKEN_WRITES.has(area);
  if (settings && !options.admin) {
    return `This changes the settings of ${name}, which github_api does only for workspace admins.`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// What needs the user's confirmation

/** Writes that only read or render, wherever they are. */
const READ_ONLY_WRITES = new Set(["markdown", "markdown/raw"]);

/** Repository writes under these segments change who can do what. */
const ACCESS_SEGMENTS = new Set(["collaborators", "invitations", "keys", "teams"]);
const SECRET_SEGMENTS = new Set(["secrets"]);

/**
 * Why a call would change GitHub in a way that is hard or impossible to undo,
 * or that changes who may do what: the user must confirm it first. Null for reads and ordinary writes (opening an
 * issue or a pull request, commenting, labelling, pushing a file through the
 * contents API, re-running a workflow).
 *
 * The rule leans to asking: every DELETE, every GraphQL mutation, and every
 * write outside a repository.
 */
export function destructiveReason(
  method: GitHubApiMethod,
  parsed: GitHubApiPath,
  body: Record<string, unknown> | undefined
): string | null {
  if (method === "GET") return null;
  if (method === "DELETE") return "it deletes something on GitHub";

  const target = parsed.target;
  if (target.kind === "graphql") {
    const query = typeof body?.query === "string" ? body.query : "";
    // Any "mutation" word counts, even in a comment: asking too often is
    // safer than parsing GraphQL to ask too rarely.
    return /\bmutation\b/i.test(query) ? "it runs a GraphQL mutation, which can change anything the app may" : null;
  }
  if (target.kind !== "repository") {
    if (READ_ONLY_WRITES.has(parsed.segments.join("/"))) return null;
    return "it changes something outside a single repository (an organization, its members or teams, or the installation)";
  }

  const rest = target.rest;
  const [area, id, sub] = rest;
  const has = (segment: string) => rest.includes(segment);
  if (rest.length === 0) {
    return "it changes the repository's own settings (its name, visibility, default branch or archiving)";
  }
  if (area === "transfer") return "it transfers the repository to another owner";
  if (area === "pulls" && sub === "merge") return "it merges a pull request";
  if (area === "merges") return "it merges one branch into another";
  if (area === "git" && id === "refs" && method === "PATCH") {
    return body?.force === true
      ? "it force-moves a branch or tag, which can drop commits"
      : "it moves a branch or tag";
  }
  if (area === "branches" && rest[rest.length - 1] === "rename") return "it renames a branch";
  if (has("protection") || area === "rulesets" || (area === "tags" && id === "protection")) {
    return "it changes branch or tag protection";
  }
  if (rest.some((segment) => SECRET_SEGMENTS.has(segment))) {
    return "it sets a secret, replacing any value it had";
  }
  if (ACCESS_SEGMENTS.has(area)) return "it changes who can access the repository";
  if (area === "hooks") return "it changes the repository's webhooks";
  if (area === "environments" && (rest.length === 2 || sub === "deployment-branch-policies" || sub === "deployment_protection_rules")) {
    return "it changes a deployment environment's protection rules";
  }
  if (area === "actions" && (id === "permissions" || id === "runners" || id === "oidc")) {
    return "it changes the repository's Actions permissions or runners";
  }
  if (area === "vulnerability-alerts" || area === "automated-security-fixes" || area === "private-vulnerability-reporting") {
    return "it changes the repository's security settings";
  }
  return null;
}

// ---------------------------------------------------------------------------
// Confirmations

/** A new confirmation code, from `CONFIRMATION_CODE_ALPHABET`. */
export function newConfirmationCode(): string {
  let code = "";
  for (let i = 0; i < CONFIRMATION_CODE_LENGTH; i++) {
    code += CONFIRMATION_CODE_ALPHABET[randomInt(CONFIRMATION_CODE_ALPHABET.length)];
  }
  return code;
}

export { confirmedCodes, normalizeConfirmationCode };

/** JSON with sorted keys, so the same request always has the same fingerprint. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * What a confirmation is for: the workspace, the connection and the exact
 * request. A confirmed code works for this request only.
 */
export function requestFingerprint(request: {
  workspaceId: string;
  credentialId: string;
  method: GitHubApiMethod;
  path: string;
  body?: Record<string, unknown>;
  accept?: string;
}): string {
  return createHash("sha256")
    .update(
      canonicalJson([
        request.workspaceId,
        request.credentialId,
        request.method,
        request.path,
        request.body ?? null,
        request.accept ?? null,
      ])
    )
    .digest("hex");
}

// ---------------------------------------------------------------------------
// Permissions

/** Permissions that reach an organization rather than its repositories. */
export const isOrganizationPermission = (name: string) =>
  name.startsWith("organization_") || name === "members" || name === "team_discussions";

/**
 * The permissions of a director's token: everything the installation granted
 * the app, except `workflows` when the connection doesn't let agents change
 * workflow files, `administration` for a plain member (repository settings
 * stay with workspace admins), and the organization's own permissions for a
 * caller who isn't a workspace admin (their token reaches only the
 * workspace's repositories).
 */
export function directorPermissions(
  granted: Record<string, string>,
  options: { workflows: boolean; organization: boolean; admin?: boolean }
): Record<string, string> {
  const admin = options.admin ?? options.organization;
  const out: Record<string, string> = {};
  for (const [name, level] of Object.entries(granted)) {
    if (typeof level !== "string") continue;
    if (name === "workflows" && !options.workflows) continue;
    if (name === "administration" && !admin) continue;
    if (!options.organization && isOrganizationPermission(name)) continue;
    out[name] = level;
  }
  return out;
}

// ---------------------------------------------------------------------------
// The request

const MEDIA_TYPE = /^application\/(?:json|vnd\.github(?:[.+][a-z0-9-]+)*)$/i;

/** A media type for `Accept`: GitHub's own (`application/vnd.github.diff`) or JSON. */
export function acceptHeader(accept: string | undefined): string {
  if (accept === undefined) return "application/vnd.github+json";
  const value = accept.trim();
  if (!MEDIA_TYPE.test(value)) {
    throw new GitHubApiError(
      'accept is one of GitHub\'s media types, e.g. "application/vnd.github.diff" or "application/vnd.github.raw+json".'
    );
  }
  return value;
}

export type GitHubApiRequest = {
  method: GitHubApiMethod;
  /** `parseGitHubApiPath(...).path`. */
  path: string;
  body?: Record<string, unknown>;
  accept?: string;
};

export type GitHubApiResponse = {
  status: number;
  ok: boolean;
  /** Pagination: GitHub's `Link` header. */
  link?: string;
  /** Left when the remaining rate limit is low. */
  rateLimitRemaining?: number;
  /** A redirect that wasn't followed. */
  location?: string;
  contentType?: string;
  /** The JSON, the text, or null for an empty response. */
  body: unknown;
  /** What was left out of `body`. */
  note?: string;
};

type Options = {
  /** For tests. */
  fetch?: typeof fetch;
  signal?: AbortSignal;
};

/**
 * One request to api.github.com with the installation's token or a person's own. A redirect on
 * api.github.com (a renamed repository) is followed with the token; a GET
 * that redirects elsewhere (a job log in storage) is followed once without
 * it, and a text answer is cut to its end. Throws `GitHubApiError` when
 * GitHub can't be reached; GitHub's own errors are a response like any other.
 */
export async function callGitHubApi(
  token: string,
  request: GitHubApiRequest,
  options: Options = {}
): Promise<GitHubApiResponse> {
  const body = request.body === undefined || request.method === "GET" ? undefined : JSON.stringify(request.body);
  if (body !== undefined && body.length > MAX_REQUEST_BODY_CHARS) {
    throw new GitHubApiError(`The body is over ${MAX_REQUEST_BODY_CHARS.toLocaleString("en-US")} characters.`);
  }
  const headers: Record<string, string> = {
    Accept: acceptHeader(request.accept),
    "User-Agent": "ApexBuild",
    "X-GitHub-Api-Version": "2022-11-28",
    Authorization: `Bearer ${token}`,
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";

  let url = new URL(request.path, GITHUB_API);
  let method: string = request.method;
  let send = body;
  for (let redirects = 0; ; redirects++) {
    const response = await send_(url, { method, headers, body: send }, options);
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || !location) {
      return toResponse(response, "head");
    }
    let next: URL;
    try {
      next = new URL(location, url);
    } catch {
      return toResponse(response, "head");
    }
    if (next.origin === GITHUB_API) {
      if (redirects >= MAX_API_REDIRECTS) return { ...(await toResponse(response, "head")), location: next.toString() };
      // 303, and 301/302 for anything but GET, become a GET, as browsers do.
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method !== "GET")) {
        method = "GET";
        send = undefined;
        delete headers["Content-Type"];
      }
      await response.body?.cancel().catch(() => {});
      url = next;
      continue;
    }
    await response.body?.cancel().catch(() => {});
    if (method !== "GET" || next.protocol !== "https:") {
      return { status: response.status, ok: false, location: "(another server)", body: null };
    }
    // Storage for a log or an archive: signed in its URL, so the token
    // stays behind.
    const stored = await send_(next, { method: "GET", headers: { "User-Agent": "ApexBuild" } }, options);
    const result = await toResponse(stored, "tail");
    return { ...result, status: stored.ok ? response.status : stored.status };
  }
}

async function send_(
  url: URL,
  init: { method: string; headers: Record<string, string>; body?: string },
  { fetch: fetchImpl = fetch, signal }: Options
): Promise<Response> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    return await fetchImpl(url, {
      method: init.method,
      headers: init.headers,
      ...(init.body !== undefined && { body: init.body }),
      redirect: "manual",
      signal: abort,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    if (timeout.aborted) throw new GitHubApiError("GitHub didn't answer in time. Try again.", 504);
    throw new GitHubApiError("Couldn't reach GitHub. Try again in a moment.", 502);
  }
}

const isJson = (type: string) => /[/+]json\b/i.test(type);
const isText = (type: string) =>
  /^text\//i.test(type) || /\bvnd\.github[^;]*\.(?:diff|patch|raw|html|text|sha)\b/i.test(type) || /\bx-(?:diff|patch)\b/i.test(type);

/**
 * A response as the model reads it. `head` keeps the start of a long body
 * (an API answer); `tail` keeps the end (a log). Binary content isn't read.
 */
async function toResponse(response: Response, keep: "head" | "tail"): Promise<GitHubApiResponse> {
  const contentType = response.headers.get("content-type") ?? "";
  const out: GitHubApiResponse = { status: response.status, ok: response.ok, body: null };
  const link = response.headers.get("link");
  if (link) out.link = link;
  const remaining = Number(response.headers.get("x-ratelimit-remaining") ?? Number.NaN);
  if (Number.isFinite(remaining) && remaining < 100) out.rateLimitRemaining = remaining;
  if (contentType && !isJson(contentType)) out.contentType = contentType.split(";")[0].trim();

  if (response.status === 204 || response.status === 304 || !response.body) {
    await response.body?.cancel().catch(() => {});
    return out;
  }
  if (contentType && !isJson(contentType) && !isText(contentType)) {
    await response.body.cancel().catch(() => {});
    const size = response.headers.get("content-length");
    out.body = null;
    out.note = `Binary content (${out.contentType}${size ? `, ${size} bytes` : ""}) isn't shown.`;
    return out;
  }

  const { text, skipped } = await readCapped(response, keep);
  if (text.includes("\u0000")) {
    out.note = "Binary content isn't shown.";
    return out;
  }
  if (isJson(contentType) || (!contentType && /^\s*[[{]/.test(text))) {
    if (!skipped) {
      try {
        out.body = text ? JSON.parse(text) : null;
        return out;
      } catch {
        // Not JSON after all: the text, below.
      }
    }
  }
  if (keep === "tail" && text.length > LOG_TAIL_CHARS) {
    out.body = text.slice(-LOG_TAIL_CHARS);
    out.note = `The first ${(text.length - LOG_TAIL_CHARS + skipped).toLocaleString("en-US")} characters are left out: this is the end.`;
    return out;
  }
  out.body = text;
  if (skipped) {
    out.note =
      keep === "tail"
        ? `The first ${skipped.toLocaleString("en-US")} bytes are left out: this is the end.`
        : `Only the first ${MAX_RESPONSE_BYTES.toLocaleString("en-US")} bytes were read. Ask for less (per_page, a narrower path).`;
  }
  return out;
}

/** The body as text, at most `MAX_RESPONSE_BYTES` of it: its start or its end. */
async function readCapped(response: Response, keep: "head" | "tail"): Promise<{ text: string; skipped: number }> {
  const reader = response.body!.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let skipped = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    if (size <= MAX_RESPONSE_BYTES) continue;
    if (keep === "head") {
      skipped = size - MAX_RESPONSE_BYTES;
      await reader.cancel().catch(() => {});
      break;
    }
    while (size - chunks[0].byteLength >= MAX_RESPONSE_BYTES) {
      size -= chunks[0].byteLength;
      skipped += chunks.shift()!.byteLength;
    }
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const bytes = keep === "head" ? all.subarray(0, MAX_RESPONSE_BYTES) : all;
  return { text: new TextDecoder().decode(bytes), skipped };
}
