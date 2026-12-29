// Make what `docker save` or `podman save` wrote into the one form BoxLite
// takes: an OCI layout with a single image, its layers plain or gzip.
//
// Engines differ. Docker writes an OCI layout, whose index may list several
// platforms and a build's attestations. Podman behind Docker's client writes
// only Docker's older format. And a layer may be zstd, which BoxLite would take
// for a damaged tar.
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, copyFile, mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createZstdDecompress } from "node:zlib";

import { sha256 } from "./files.ts";

type Descriptor = {
  mediaType?: string;
  digest: string;
  size?: number;
  platform?: { os?: string; architecture?: string };
  annotations?: Record<string, string>;
};
type Manifest = { schemaVersion: 2; mediaType?: string; config: Descriptor; layers: Descriptor[]; manifests?: Descriptor[] };

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const ARCH: Partial<Record<NodeJS.Architecture, string>> = { x64: "amd64", arm64: "arm64" };

export type ImageLayout = {
  /** The layers' digests in order: BoxLite names the converted disk after them. */
  layers: string[];
};

/** Rewrite the layout in `directory`. Rejects with a message for a person when it can't run here. */
export async function normalizeLayout(directory: string, arch: NodeJS.Architecture = process.arch): Promise<ImageLayout> {
  const blob = (digest: string) => {
    // It becomes a path.
    if (!DIGEST.test(digest)) throw new Error("The engine's export of the image has an unknown digest.");
    return path.join(directory, "blobs", "sha256", digest.slice(7));
  };
  const exists = (file: string) => access(file).then(() => true, () => false);
  const readBlob = async (digest: string) => JSON.parse(await readFile(blob(digest), "utf8"));
  const writeBlob = async (value: unknown): Promise<Descriptor> => {
    const text = JSON.stringify(value);
    const digest = `sha256:${createHash("sha256").update(text).digest("hex")}`;
    await writeFile(blob(digest), text);
    return { mediaType: MANIFEST, digest, size: Buffer.byteLength(text) };
  };

  let manifest: Manifest | undefined;
  if (await exists(path.join(directory, "index.json"))) {
    const wanted = ARCH[arch];
    const search = async (descriptors: Descriptor[], depth: number): Promise<Manifest | undefined> => {
      for (const { digest, platform } of descriptors) {
        // An attestation's platform is "unknown".
        if (platform?.os && (platform.os !== "linux" || platform.architecture !== wanted)) continue;
        // The index also lists what the engine never pulled.
        if (!(await exists(blob(digest)))) continue;
        const found = (await readBlob(digest)) as Manifest;
        if (found.manifests && depth < 3) {
          const inner = await search(found.manifests, depth + 1);
          if (inner) return inner;
        } else if (found.config && found.layers) return found;
      }
      return undefined;
    };
    manifest = await search(JSON.parse(await readFile(path.join(directory, "index.json"), "utf8")).manifests ?? [], 0);
  } else if (await exists(path.join(directory, "manifest.json"))) {
    manifest = await fromDockerArchive(directory);
  } else {
    throw new Error("The engine's export of the image was cut short.");
  }
  if (!manifest) throw new Error(`The image has no version for this machine (linux/${ARCH[arch] ?? arch}).`);

  for (const { digest } of [manifest.config, ...manifest.layers]) {
    if (!(await exists(blob(digest)))) throw new Error("The engine's export of the image is incomplete.");
    // Also finds a tar that ended early, which `tar` takes for a whole one.
    if (`sha256:${await sha256(blob(digest))}` !== digest) throw new Error("The engine's export of the image is damaged.");
  }
  const config = await readBlob(manifest.config.digest);
  if (config.os !== "linux" || config.architecture !== ARCH[arch]) {
    throw new Error(`The image is for ${config.os}/${config.architecture}, but this machine needs linux/${ARCH[arch] ?? arch}.`);
  }

  const layers: Descriptor[] = [];
  for (const layer of manifest.layers) layers.push((await isZstd(blob(layer.digest))) ? await decompress(directory, blob, layer) : layer);
  const final = await writeBlob({ schemaVersion: 2, mediaType: MANIFEST, config: manifest.config, layers });
  await writeFile(path.join(directory, "index.json"), JSON.stringify({ schemaVersion: 2, manifests: [final] }));
  await writeFile(path.join(directory, "oci-layout"), JSON.stringify({ imageLayoutVersion: "1.0.0" }));
  return { layers: layers.map((layer) => layer.digest) };
}

async function isZstd(file: string): Promise<boolean> {
  const handle = await open(file, "r");
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(4), 0, 4, 0);
    return bytesRead === 4 && buffer.readUInt32LE() === 0xfd2fb528;
  } finally {
    await handle.close();
  }
}

/** The config names layers by their uncompressed content, so it stays right. */
async function decompress(directory: string, blob: (digest: string) => string, layer: Descriptor): Promise<Descriptor> {
  const temporary = path.join(directory, "layer.tmp");
  const hash = createHash("sha256");
  let size = 0;
  await pipeline(
    createReadStream(blob(layer.digest)),
    createZstdDecompress(),
    new Transform({
      transform(chunk, _encoding, done) {
        hash.update(chunk);
        size += chunk.length;
        done(null, chunk);
      },
    }),
    createWriteStream(temporary),
  );
  const digest = `sha256:${hash.digest("hex")}`;
  await rename(temporary, blob(digest));
  await rm(blob(layer.digest), { force: true });
  return { mediaType: "application/vnd.oci.image.layer.v1.tar", digest, size };
}

/** `manifest.json`: `[{ Config: path, Layers: [path] }]`, the files named as the engine liked. */
async function fromDockerArchive(directory: string): Promise<Manifest> {
  const [image] = JSON.parse(await readFile(path.join(directory, "manifest.json"), "utf8")) as { Config: string; Layers: string[] }[];
  if (!image) throw new Error("The engine's export of the image is empty.");
  const root = await realpath(directory);
  await mkdir(path.join(directory, "blobs", "sha256"), { recursive: true });
  const add = async (name: string, mediaType: string): Promise<Descriptor> => {
    // Docker wrote a layer that comes twice as a link to the first.
    const file = await realpath(path.join(directory, name));
    if (!file.startsWith(root + path.sep)) throw new Error("The engine's export of the image leads out of itself.");
    const digest = await sha256(file);
    const target = path.join(root, "blobs", "sha256", digest);
    // Not a rename: a second link may lead to the same file.
    if (file !== target) await copyFile(file, target);
    return { mediaType, digest: `sha256:${digest}`, size: (await stat(target)).size };
  };
  const config = await add(image.Config, "application/vnd.oci.image.config.v1+json");
  const layers: Descriptor[] = [];
  for (const layer of image.Layers) layers.push(await add(layer, "application/vnd.oci.image.layer.v1.tar"));
  return { schemaVersion: 2, config, layers };
}
