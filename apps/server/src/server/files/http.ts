// Responses of the file routes: the download headers, and errors as JSON.
import { isInlineSafe } from "@apex/protocol/files";

import type { FileRow } from "../db/schema.ts";
import { fileStorage } from "./storage.ts";
import { FileError } from "./store.ts";

/**
 * `Content-Disposition` for a download: `inline` only for types that can't
 * run script in the app's origin, with an ASCII fallback name and the real
 * one as RFC 6266 `filename*`.
 */
export function contentDisposition(name: string, contentType: string, download: boolean): string {
  const kind = !download && isInlineSafe(contentType) ? "inline" : "attachment";
  const fallback = name.replace(/[^\x20-\x7e]|["\\%]/g, "_");
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${kind}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/** Text is served as UTF-8 so browsers don't guess. */
const servedType = (contentType: string) =>
  contentType.startsWith("text/") ? `${contentType}; charset=utf-8` : contentType;

/**
 * The file's content: the content itself. Never runs in the app's origin: `nosniff`, and a sandbox
 * CSP in case a browser renders it anyway.
 */
export async function serveFile(file: FileRow, opts: { download: boolean }): Promise<Response> {
  const storage = await fileStorage();
  const contentType = servedType(file.contentType);
  const disposition = contentDisposition(file.name, file.contentType, opts.download);
  const content = await storage.get(file.storageKey);
  if (!content) return Response.json({ error: "The file's content is missing." }, { status: 404 });
  return new Response(content.body, {
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(content.size),
      "Content-Disposition": disposition,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'none'",
      "Cache-Control": "private, max-age=3600",
    },
  });
}

/** `FileError` as JSON; anything else is rethrown. */
export function fileErrorResponse(err: unknown): Response {
  if (err instanceof FileError) {
    return Response.json({ error: err.message }, { status: err.status });
  }
  throw err;
}
