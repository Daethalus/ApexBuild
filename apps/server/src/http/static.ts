// The web app's files: a static single-page app, so every path without a file
// gets `index.html` and the app's router takes it from there. A missing asset
// is a 404: a page of an older version must not load HTML as a script.
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
};

/** The file `pathname` names inside `root`, or null. */
async function fileAt(root: string, pathname: string): Promise<{ file: string; size: number } | null> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const file = path.join(root, decoded);
  if (!file.startsWith(root + path.sep)) return null;
  try {
    const info = await stat(file);
    return info.isFile() ? { file, size: info.size } : null;
  } catch {
    return null;
  }
}

function send({ file, size }: { file: string; size: number }, cacheControl: string): Response {
  return new Response(Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>, {
    headers: {
      "Content-Type": CONTENT_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream",
      "Content-Length": String(size),
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** The file of the web app for a page or asset request. */
export async function serveWebApp(directory: string | null, pathname: string): Promise<Response> {
  const root = directory && path.resolve(directory);
  const found = root ? await fileAt(root, pathname) : null;
  // Vite names the files in `assets/` by their content, so they never change.
  if (found) return send(found, pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache");
  if (pathname.startsWith("/assets/")) return new Response("Not found\n", { status: 404 });
  const index = root ? await fileAt(root, "/index.html") : null;
  if (index) return send(index, "no-cache");
  return new Response("The web app isn't built. The API is at /api.\n", {
    status: 404,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}
