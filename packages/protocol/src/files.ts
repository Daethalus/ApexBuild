// Files in sessions: what users attach to their messages, and what agents send
// back with the `send_file` tool. No dependencies: safe to import from the
// browser, the backend and the runner.
//
//   Browser  POST /api/workspaces/:workspace/sessions/:id/files?name=<name>  raw body → `UploadFileResponse` (201)
//            GET  /api/workspaces/:workspace/files/:id[?download=1]         the content (or a redirect to it)
//   Runner   GET  /api/runner/runs/:id/files/:fileId     the content of an `AssignedFile`
//            POST /api/runner/runs/:id/files?name=<name> raw body → `UploadFileResponse` (201)

/** A file attached to a message. Its content is served by `GET /api/workspaces/:workspace/files/:id` (`fileUrl`). */
export type FileAttachment = {
  /** UUID. */
  id: string;
  /** Shown in the chat and used for downloads, e.g. "report.pdf". Never contains a path separator. */
  name: string;
  /** MIME type; "application/octet-stream" when unknown. */
  contentType: string;
  /** In bytes. */
  size: number;
};

/** What the composer checks before uploading; the backend enforces the same limits. */
export type FileLimits = {
  /** Largest file, in bytes. */
  maxBytes: number;
  /** Most files on one message. */
  maxPerMessage: number;
};

/** Response (201) of both upload routes. */
export type UploadFileResponse = { file: FileAttachment };

/**
 * A file the runner downloads into the agent's working directory before the
 * agent starts: every file attached to the session's messages so far, newest
 * last, up to a limit.
 */
export type AssignedFile = FileAttachment & {
  /**
   * Where it goes, relative to the working directory, e.g.
   * "attachments/report.pdf". Always inside `ATTACHMENTS_DIR`, unique within
   * the run.
   */
  path: string;
};

/** The directory, relative to the agent's working directory, that attachments are restored into. */
export const ATTACHMENTS_DIR = "attachments";

/** Longest file name kept; longer names are cut, keeping the extension. */
export const MAX_FILE_NAME_CHARS = 200;

/**
 * Browser URL of a file's content, under the workspace the session belongs
 * to. `download`: always a download, never shown inline.
 */
export function fileUrl(
  workspace: string,
  id: string,
  options?: { download?: boolean }
): string {
  return `/api/workspaces/${encodeURIComponent(workspace)}/files/${encodeURIComponent(id)}${
    options?.download ? "?download=1" : ""
  }`;
}

/** Raster images the browser shows inline and the chat previews. SVG is not one: it can run script. */
const PREVIEW_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
]);

/** The chat shows a thumbnail of these; other files are a chip with a download link. */
export function isPreviewableImage(contentType: string): boolean {
  return PREVIEW_IMAGE_TYPES.has(contentType.toLowerCase());
}

/**
 * Content types `GET /api/workspaces/:workspace/files/:id` may serve inline (`Content-Disposition:
 * inline`). Everything else is sent as a download, so an uploaded HTML or SVG
 * file never runs in the app's origin.
 */
export function isInlineSafe(contentType: string): boolean {
  const type = contentType.toLowerCase();
  return PREVIEW_IMAGE_TYPES.has(type) || type === "application/pdf" || type === "text/plain";
}

const TYPES_BY_EXTENSION: Record<string, string> = {
  // Images
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  bmp: "image/bmp",
  tif: "image/tiff",
  tiff: "image/tiff",
  heic: "image/heic",
  // Documents
  pdf: "application/pdf",
  txt: "text/plain",
  log: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  xml: "application/xml",
  json: "application/json",
  jsonl: "application/x-ndjson",
  ndjson: "application/x-ndjson",
  yaml: "application/yaml",
  yml: "application/yaml",
  toml: "application/toml",
  rtf: "application/rtf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  epub: "application/epub+zip",
  // Code
  js: "text/javascript",
  mjs: "text/javascript",
  ts: "text/plain",
  tsx: "text/plain",
  jsx: "text/plain",
  py: "text/x-python",
  sh: "application/x-sh",
  sql: "application/sql",
  // Archives
  zip: "application/zip",
  gz: "application/gzip",
  tgz: "application/gzip",
  tar: "application/x-tar",
  "7z": "application/x-7z-compressed",
  // Media
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  // Other
  wasm: "application/wasm",
  ttf: "font/ttf",
  otf: "font/otf",
  woff: "font/woff",
  woff2: "font/woff2",
};

/** MIME type for a file name, by its extension; "application/octet-stream" when unknown. */
export function contentTypeFor(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "application/octet-stream";
  return TYPES_BY_EXTENSION[name.slice(dot + 1).toLowerCase()] ?? "application/octet-stream";
}

/** A well-formed MIME type, e.g. "image/png" or "text/plain; charset=utf-8". */
export function isContentType(value: string): boolean {
  return (
    value.length <= 255 &&
    /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*(\s*;\s*[a-z0-9!#$&^_.+-]+=("[^"]*"|[a-z0-9!#$&^_.+-]+))*$/i.test(
      value
    )
  );
}

/**
 * A file name that is safe to show, to send in `Content-Disposition` and to
 * write into a directory: the last path segment, without control characters,
 * not "." or "..", without leading dots or trailing spaces and dots, at most
 * `MAX_FILE_NAME_CHARS` (the extension is kept when cutting). "file" when
 * nothing is left.
 */
export function sanitizeFileName(name: string): string {
  let clean = name
    .normalize("NFC")
    .split(/[\\/]/)
    .pop()!
    // Control characters, and the ones Windows forbids in names.
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "");
  if ([...clean].length > MAX_FILE_NAME_CHARS) {
    const chars = [...clean];
    const dot = clean.lastIndexOf(".");
    const extension = dot > 0 && clean.length - dot <= 16 ? [...clean.slice(dot)] : [];
    clean = chars.slice(0, MAX_FILE_NAME_CHARS - extension.length).join("").trimEnd() +
      extension.join("");
  }
  return clean || "file";
}

/** "820 B", "14.2 KB", "3.1 MB", "1.4 GB" (powers of 1024). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1).replace(/\.0$/, "")} ${units[unit]}`;
}
