// Which build of ApexBuild is the newest: asks the registry of the published image
// for the tag `latest`, without signing in and without downloading it.
import { type Build, buildFrom, RELEASED_IMAGE } from "@apex/protocol/updates";

const TIMEOUT_MS = 20_000;
/** A manifest or an image's configuration has a few KB. */
const MAX_CHARS = 1_000_000;
const MANIFESTS = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");
const DIGEST = /^sha256:[0-9a-f]{64}$/;

type Manifest = {
  manifests?: { digest: string; platform?: { os?: string; architecture?: string } }[];
  config?: { digest: string };
};

/** Tests have a registry of their own. */
const registryUrl = (): string => process.env.APEX_UPDATE_REGISTRY_URL ?? `https://${RELEASED_IMAGE.split("/")[0]}`;

/** Null when the newest image doesn't say which build it is: it was published before there were updates. */
export async function newestBuild(arch: string = process.arch): Promise<Build | null> {
  const base = registryUrl();
  const name = RELEASED_IMAGE.split("/").slice(1).join("/");
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const read = async <T>(path: string, headers: Record<string, string>): Promise<T> => {
    const response = await fetch(`${base}${path}`, { headers, signal });
    if (!response.ok) throw new Error(`${new URL(base).host} answered ${response.status}.`);
    const text = await response.text();
    if (text.length > MAX_CHARS) throw new Error(`${new URL(base).host} answered too much.`);
    return JSON.parse(text) as T;
  };
  const digest = (value: string | undefined): string => {
    if (!value || !DIGEST.test(value)) throw new Error("The registry's answer can't be read.");
    return value;
  };
  try {
    const { token } = await read<{ token?: string }>(`/token?service=ghcr.io&scope=repository:${name}:pull`, {});
    const headers = { Authorization: `Bearer ${token ?? ""}` };
    let manifest = await read<Manifest>(`/v2/${name}/manifests/latest`, { ...headers, Accept: MANIFESTS });
    if (manifest.manifests) {
      const architecture = arch === "x64" ? "amd64" : arch;
      const own = manifest.manifests.find(({ platform }) => platform?.os === "linux" && platform.architecture === architecture);
      if (!own) throw new Error(`The newest image isn't there for ${architecture}.`);
      manifest = await read<Manifest>(`/v2/${name}/manifests/${digest(own.digest)}`, { ...headers, Accept: MANIFESTS });
    }
    const image = await read<{ config?: { Env?: string[] | null } }>(`/v2/${name}/blobs/${digest(manifest.config?.digest)}`, headers);
    const env = (image.config?.Env ?? []).map((entry): [string, string] => {
      const at = entry.indexOf("=");
      return [entry.slice(0, at), entry.slice(at + 1)];
    });
    return buildFrom(Object.fromEntries(env));
  } catch (err) {
    const { name: kind, message, cause } = err as Error & { cause?: { message?: string } };
    if (kind === "TimeoutError") throw new Error("The registry didn't answer in time.");
    // `fetch` itself only says "fetch failed".
    if (cause?.message) throw new Error(`The registry can't be reached: ${cause.message}`);
    throw new Error(message);
  }
}
