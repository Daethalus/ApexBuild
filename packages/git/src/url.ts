// Repository URLs, web links and secret redaction. Shared by the backend (to
// validate what users add), the runner (to report links) and the app (to show
// them). Nothing here runs a command or touches the network.

const NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;

export type ParsedRepositoryUrl = {
  /** The normalized clone URL: lowercase host, no trailing slash, `.git` kept if given. */
  url: string;
  /** `scheme://host[:port]`, the scope of the auth header. */
  origin: string;
  /** Lowercase `host[:port]`. */
  host: string;
  /** A valid repository name derived from the last path segment. */
  suggestedName: string;
};

/**
 * Validate and normalize a repository URL. By default only HTTPS is allowed,
 * because the runner sends tokens over it. `allowedProtocols` is for tests
 * (and for self-hosted setups that really do use another protocol).
 */
export function parseRepositoryUrl(
  input: string,
  allowedProtocols: readonly string[] = ["https"]
): ParsedRepositoryUrl {
  const raw = input.trim();
  if (!raw) throw new Error("Enter the repository's HTTPS URL.");
  // scp-style `git@host:org/repo` is not a URL and can't carry an auth header.
  if (/^[^/?#\s]+@[^/?#\s:]+:.+$/.test(raw)) {
    throw new Error("Use the repository's HTTPS URL.");
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Enter a valid HTTPS repository URL, e.g. https://github.com/acme/web.");
  }

  const protocol = parsed.protocol.replace(/:$/, "").toLowerCase();
  const allowed = new Set(allowedProtocols.map((p) => p.toLowerCase()));
  if (!allowed.has(protocol)) throw new Error("Use the repository's HTTPS URL.");
  if (parsed.username || parsed.password) {
    throw new Error("Remove the credentials from the URL and add a token instead.");
  }
  if (parsed.search) throw new Error("Remove the query string from the repository URL.");
  if (parsed.hash) throw new Error("Remove the fragment from the repository URL.");

  const host = parsed.host.toLowerCase();
  if (protocol !== "file" && !host) throw new Error("The repository URL needs a host.");
  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments.length === 0) {
    throw new Error("The URL must include the repository's path, e.g. https://github.com/acme/web.");
  }

  // Keep percent-encoding as given, but don't leave trailing slashes. The
  // path is always at least one segment, so "/" can't become empty.
  const pathname = `/${segments.join("/")}`;
  const origin = protocol === "file" ? "file://" : `${protocol}://${host}`;
  return {
    url: `${origin}${pathname}`,
    origin,
    host,
    suggestedName: suggestName(segments.at(-1)!),
  };
}

export function isRepositoryName(value: unknown): value is string {
  return typeof value === "string" && NAME.test(value);
}

/** The URL's last path segment, without `.git`, lowercased and sanitized. */
export function suggestName(segment: string): string {
  let name = segment;
  try {
    name = decodeURIComponent(segment);
  } catch {
    // Keep the raw segment when it isn't valid percent-encoding.
  }
  name = name.replace(/\.git$/i, "").toLowerCase();
  name = name
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[^a-z0-9]+$/, "")
    .slice(0, 63);
  return name && NAME.test(name) ? name : "repository";
}

export type WebLinks = {
  /** The branch on the host. */
  branch: string;
  /** A page that opens a pull/merge request from it, when the host has one. */
  compare?: string;
};

/**
 * Links for a branch on its host: GitHub and GitLab-style hosts get a branch
 * page and a compare (pull/merge request) page. Other hosts get nothing; the
 * runner then omits the links.
 */
export function webLinks(
  url: string,
  branch: string,
  defaultBranch: string
): WebLinks | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (!host) return null;
  const base = `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "").replace(/\.git$/i, "")}`;
  const branchPath = branch.split("/").map(encodeURIComponent).join("/");
  const branchQuery = encodeURIComponent(branch);
  const defaultPath = defaultBranch.split("/").map(encodeURIComponent).join("/");

  if (host === "github.com") {
    return {
      branch: `${base}/tree/${branchPath}`,
      compare: `${base}/compare/${defaultPath}...${branchPath}?expand=1`,
    };
  }
  if (host.includes("gitlab")) {
    return {
      branch: `${base}/-/tree/${branchPath}`,
      compare: `${base}/-/merge_requests/new?merge_request[source_branch]=${branchQuery}`,
    };
  }
  return null;
}

/**
 * Replace every secret in `text` with `***`, including a secret that appears
 * inside a Basic-auth base64 value. Used for every git error message and log
 * line: the runner handles tokens, and those must never reach a log or the
 * agent.
 */
export function redact(text: string, secrets: readonly string[]): string {
  const values = secrets.filter((s) => s.length > 0).sort((a, b) => b.length - a.length);
  if (!values.length) return text;
  let out = text;
  for (const secret of values) out = out.split(secret).join("***");
  // A Basic header is base64("username:token"); it doesn't contain the token
  // as plain text. Replace any base64-looking run that decodes to a secret.
  out = out.replace(/[A-Za-z0-9+/_-]{12,}={0,2}/g, (candidate) => {
    for (const secret of values) {
      const decoded = Buffer.from(candidate, "base64").toString("utf8");
      if (decoded.includes(secret)) return "***";
    }
    return candidate;
  });
  return out;
}

/** `base64(username:token)`, the Basic-auth value sent with a token. */
export function basicAuth(username: string, token: string): string {
  return Buffer.from(`${username}:${token}`, "utf8").toString("base64");
}
