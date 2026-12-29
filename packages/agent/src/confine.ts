// Shared helpers for guarded mode: they keep an agent on a machine that isn't
// a sandbox inside its working directory, away from private addresses, and
// away from the host's secrets. Written once so every runtime checks the same
// way.
import { lookup } from "node:dns/promises";
import { lstat, readlink, realpath } from "node:fs/promises";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";

/**
 * The paths guarded mode keeps the agent from reading: the home directory
 * (`~/.ssh`, cloud and Claude credentials) and the paths the provider listed
 * in `APEX_DENY_READ` (the server's data, other runs).
 */
export function deniedReadPaths(): string[] {
  const extra = (process.env.APEX_DENY_READ ?? "")
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
  return [...new Set([os.homedir(), ...extra])];
}

/**
 * Sites guarded shell commands may reach when `APEX_SHELL_ALLOWED_DOMAINS`
 * doesn't say: the package registries and GitHub.
 */
const DEFAULT_SHELL_ALLOWED_DOMAINS = [
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
];

/** The sites guarded shell commands may reach, from the runner's settings. */
export function shellAllowedDomains(): string[] {
  const configured = (process.env.APEX_SHELL_ALLOWED_DOMAINS ?? "")
    .split(",")
    .map((domain) => domain.trim())
    .filter(Boolean);
  return configured.length ? configured : DEFAULT_SHELL_ALLOWED_DOMAINS;
}

/** Links followed while resolving one path before giving up (a loop, say). */
const MAX_LINKS = 32;

/** Variable names that look like credentials. */
const CREDENTIAL_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH/i;

/** Git's settings from the environment: `GIT_CONFIG_COUNT` and that many pairs, and what `git -c` passes on. */
const GIT_CONFIG_NAME = /^GIT_CONFIG_(COUNT|PARAMETERS|(KEY|VALUE)_\d+)$/i;

/**
 * Hide git's settings from the environment, or show them, as a whole: with
 * only some of them every git command fails, and a value can be a password
 * (`http.*.extraHeader`). Shown are the runner's own, which turns credential
 * helpers off (`prepareAgentGitEnvironment`), and those `shown` names all of.
 */
function hideGitConfig(
  env: Readonly<Record<string, string | undefined>>,
  hidden: Set<string>,
  shown: ReadonlySet<string>
): void {
  for (const name of Object.keys(env)) {
    if (GIT_CONFIG_NAME.test(name) && !shown.has(name)) hidden.add(name);
  }
  if (env.GIT_CONFIG_COUNT === undefined) return;
  // One git can't read makes it fail too.
  const count = /^\d+$/.test(env.GIT_CONFIG_COUNT) ? Number(env.GIT_CONFIG_COUNT) : Infinity;
  const names = ["GIT_CONFIG_COUNT"];
  for (let index = 0; index < count; index++) {
    const pair = [`GIT_CONFIG_KEY_${index}`, `GIT_CONFIG_VALUE_${index}`];
    const [key, value] = pair.map((name) => env[name]);
    const own = key === "credential.helper" && value === "";
    if (!own && !(key !== undefined && value !== undefined && pair.every((name) => shown.has(name)))) {
      // Without the count, git ignores what is left of the pairs.
      hidden.add("GIT_CONFIG_COUNT");
      return;
    }
    names.push(...pair);
  }
  for (const name of names) hidden.delete(name);
}

/**
 * The environment variables guarded shell commands must not see: the names
 * the provider listed in `APEX_CREDENTIAL_ENV` (the model credentials), every
 * `APEX_*` and `ANTHROPIC_*` variable, and any other name that looks like a credential.
 * Git's settings go by what they hold, not by name (`hideGitConfig`).
 */
export function credentialEnvNames(
  env: Readonly<Record<string, string | undefined>> = process.env
): string[] {
  const listed = (env.APEX_CREDENTIAL_ENV ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  const present = Object.keys(env).filter(
    (name) =>
      name.toUpperCase().startsWith("APEX_") ||
      name.toUpperCase().startsWith("ANTHROPIC_") ||
      CREDENTIAL_NAME.test(name)
  );
  const hidden = new Set(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", ...listed, ...present]);
  // The workspace's own environment variables (Workspace → Environment
  // variables) are meant for the agent's scripts: the runner records their
  // names here so guarded-mode shell commands can read them.
  const workspace = new Set((env.APEX_WORKSPACE_ENV_NAMES ?? "").split(",").map((name) => name.trim()));
  for (const name of workspace) hidden.delete(name);
  hideGitConfig(env, hidden, workspace);
  return [...hidden];
}

/**
 * The real path of `target`, resolving links in the longest existing prefix
 * so a file that doesn't exist yet (a new subdirectory, say) counts too. A
 * link whose target doesn't exist yet is followed as well: writing through it
 * would create that target. Null when the links can't be resolved (a loop),
 * which callers treat as outside.
 */
async function realTarget(target: string, links = 0): Promise<string | null> {
  const absolute = path.resolve(target);
  const rest: string[] = [];
  for (let current = absolute; ; ) {
    try {
      const real = await realpath(current);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch {
      // Missing, a link to something missing, or not readable.
    }
    const stats = await lstat(current).catch(() => undefined);
    if (stats?.isSymbolicLink()) {
      // A dangling link (Windows junctions count): continue from its target.
      if (links >= MAX_LINKS) return null;
      const destination = await readlink(current).catch(() => undefined);
      if (destination === undefined) return null;
      const next = path.resolve(path.dirname(current), destination);
      return realTarget(path.join(next, ...rest.reverse()), links + 1);
    }
    // Missing: resolve its parent instead.
    const parent = path.dirname(current);
    if (parent === current) return absolute;
    rest.push(path.basename(current));
    current = parent;
  }
}

/** Compare paths the way the platform does. */
function normalise(value: string): string {
  let result = value;
  if (process.platform === "win32") {
    // The extended-length forms name the same locations as their plain forms.
    result = result.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/i, "");
    result = path.resolve(result).toLowerCase();
  } else {
    result = path.resolve(result);
  }
  return result;
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(normalise(root), normalise(target));
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

/**
 * Whether `target` (absolute, or relative to `workdir`) resolves inside
 * `workdir`, following links in the longest existing prefix. On Windows the
 * comparison ignores case and understands UNC and `\\?\` forms of the same
 * path.
 */
export async function insideWorkdir(workdir: string, target: string): Promise<boolean> {
  const root = await realTarget(path.resolve(workdir));
  const resolved = await realTarget(path.resolve(workdir, target));
  return root !== null && resolved !== null && isInside(root, resolved);
}

/**
 * `target` with a leading `~` expanded to the home directory, the way the
 * agent runtimes' file tools read it. Other paths are returned unchanged.
 */
export function expandHome(target: string): string {
  if (target === "~") return os.homedir();
  if (target.startsWith("~/") || target.startsWith("~\\")) {
    return path.join(os.homedir(), target.slice(2));
  }
  // `~name` (another user's home): keep it under the home's parent, outside
  // any working directory, rather than reading it as a relative folder.
  if (target.startsWith("~")) return path.join(path.dirname(os.homedir()), target.slice(1));
  return target;
}

/**
 * Whether `url` is a public http(s) address. Loopback, private (RFC 1918,
 * fc00::/7), link-local (including cloud metadata), CGNAT, unspecified,
 * multicast and `localhost` names are refused. A name is resolved first, so a
 * public name pointing at a private address is refused too.
 *
 * DNS can change between this check and the request (rebinding); that is
 * acceptable for the development provider guarded mode is for.
 */
export async function isPublicUrl(url: string | URL): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = typeof url === "string" ? new URL(url) : url;
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  if (!hostname) return false;
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost")) return false;

  if (isIP(hostname)) return !isPrivateAddress(hostname);
  try {
    const addresses = await lookup(hostname, { all: true, verbatim: true });
    return addresses.length > 0 && addresses.every((entry) => !isPrivateAddress(entry.address));
  } catch {
    return false;
  }
}

/** True for addresses that aren't publicly routable. */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isPrivateIpv4(address);
  if (family === 6) return isPrivateIpv6(address);
  // Not an address at all: don't treat it as public.
  return true;
}

function isPrivateIpv4(address: string): boolean {
  const [a, b, c] = address.split(".").map(Number);
  if (![a, b, c].every(Number.isSafeInteger)) return true;
  if (a === 0 || a === 10 || a === 127) return true; // this network, private, loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 168) return true; // private
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF, TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast and reserved
  return false;
}

function isPrivateIpv6(address: string): boolean {
  const value = address.toLowerCase();
  if (value === "::" || value === "::1") return true; // unspecified, loopback

  // IPv4-mapped addresses (::ffff:127.0.0.1 and ::ffff:7f00:1).
  const mapped = /^::ffff:(.+)$/.exec(value);
  if (mapped) {
    const rest = mapped[1];
    if (rest.includes(".")) return isPrivateAddress(rest);
    const groups = rest.split(":");
    if (groups.length === 2) {
      const [high, low] = groups.map((group) => Number.parseInt(group, 16));
      if (Number.isSafeInteger(high) && Number.isSafeInteger(low)) {
        return isPrivateAddress(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
      }
    }
  }

  const first = Number.parseInt(value.split(":")[0] || "0", 16);
  if (!Number.isSafeInteger(first)) return true;
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}
