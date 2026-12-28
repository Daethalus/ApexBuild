// Minimal web tools, offered on every run. Pi's SDK has no web tools of its
// own, so these stand in for the Claude Agent SDK's WebSearch and WebFetch:
// search results come from DuckDuckGo's HTML endpoint (no key needed) and
// fetches are reduced to readable text before the model sees them.
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { isPublicUrl } from "@apex/agent/confine";

/** How many search results to hand the model. */
const MAX_RESULTS = 8;
/** Characters of page text a fetch returns. */
const MAX_FETCH_CHARS = 20_000;
/** A single search or fetch gives up after this long. */
const REQUEST_TIMEOUT_MS = 15_000;

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

export const WEB_TOOL_NAMES = ["WebSearch", "WebFetch"];

/**
 * The web tools. `publicOnly` is guarded mode: fetches may reach public
 * addresses only, checked on every redirect.
 */
export function webTools(options: { publicOnly?: boolean } = {}): ToolDefinition[] {
  return [
    defineTool({
      name: "WebSearch",
      label: "Web Search",
      description: `Search the web and return the top ${MAX_RESULTS} results with titles, URLs and snippets. Use a focused query.`,
      parameters: Type.Object({
        query: Type.String({ description: "The search query." }),
      }),
      async execute(_toolCallId, params, signal) {
        const text = await search(params.query, signal);
        return { content: [{ type: "text", text }], details: {} };
      },
    }),
    defineTool({
      name: "WebFetch",
      label: "Web Fetch",
      description:
        "Fetch a web page and return its readable text. Use a URL from WebSearch, or one the user gave you.",
      parameters: Type.Object({
        url: Type.String({ description: "The http(s) URL to fetch." }),
      }),
      async execute(_toolCallId, params, signal) {
        const text = await fetchPage(params.url, signal, options.publicOnly === true);
        return { content: [{ type: "text", text }], details: {} };
      },
    }),
  ];
}

/** Search DuckDuckGo and format the results for the model. */
async function search(query: string, signal: AbortSignal | undefined) {
  const trimmed = query.trim();
  if (!trimmed) throw new Error("The search query is empty.");

  const response = await request(
    "https://html.duckduckgo.com/html/",
    {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": USER_AGENT,
      },
      body: new URLSearchParams({ q: trimmed }).toString(),
    },
    signal
  );
  const html = await response.text();

  const links: { url: string; title: string }[] = [];
  const snippets: string[] = [];
  for (const match of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const attributes = match[1] ?? "";
    const classes = attribute(attributes, "class").split(/\s+/);
    if (classes.includes("result__a")) {
      const url = resultUrl(attribute(attributes, "href"));
      if (!url || url.includes("duckduckgo.com/y.js")) continue;
      links.push({ url, title: textOf(match[2] ?? "") });
    } else if (classes.includes("result__snippet")) {
      snippets.push(textOf(match[2] ?? ""));
    }
  }

  if (!links.length) {
    return `No web results found for "${trimmed}". Try a different query.`;
  }

  const results = links.slice(0, MAX_RESULTS).map((link, i) => {
    const snippet = snippets[i];
    return [`${i + 1}. ${link.title || link.url}`, `   ${link.url}`, ...(snippet ? [`   ${snippet}`] : [])].join(
      "\n"
    );
  });
  return `Web results for "${trimmed}":\n\n${results.join("\n\n")}`;
}

/** Fetch a URL and return its readable text. */
async function fetchPage(url: string, signal: AbortSignal | undefined, publicOnly = false) {
  const parsed = parseHttpUrl(url);
  const init = { headers: { "user-agent": USER_AGENT } };
  const response = publicOnly
    ? await requestPublic(parsed.toString(), init, signal)
    : await request(parsed.toString(), init, signal);
  const body = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  const text = /html|xml/i.test(contentType) || /^\s*</.test(body) ? htmlToText(body) : body.trim();
  const header = `URL: ${response.url || parsed.toString()}\nStatus: ${response.status}`;
  return `${header}\n\n${clip(text || "(The page has no readable text.)", MAX_FETCH_CHARS)}`;
}

async function request(
  url: string,
  init: RequestInit,
  signal: AbortSignal | undefined,
  options: { manualRedirects?: boolean } = {}
) {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      redirect: options.manualRedirects ? "manual" : "follow",
      signal: combined,
    });
  } catch (err) {
    if (timeout.aborted) {
      throw new Error(`The request timed out after ${REQUEST_TIMEOUT_MS / 1_000} seconds.`);
    }
    throw new Error(requestErrorMessage(err));
  }
  const redirect = options.manualRedirects && REDIRECT_STATUSES.has(response.status);
  if (!response.ok && !redirect) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`The request failed with HTTP ${response.status} ${response.statusText}.`.trim());
  }
  return response;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

/**
 * Fetch a URL, following redirects by hand so every hop is checked with
 * `isPublicUrl`. A redirect to a private address is refused before its
 * request is made.
 */
async function requestPublic(url: string, init: RequestInit, signal: AbortSignal | undefined) {
  let current = url;
  for (let redirects = 0; ; redirects++) {
    if (!(await isPublicUrl(current))) {
      throw new Error("Only public http(s) URLs can be fetched.");
    }
    if (redirects > MAX_REDIRECTS) throw new Error("The request had too many redirects.");
    const response = await request(current, init, signal, { manualRedirects: true });
    const location = response.headers.get("location");
    if (!REDIRECT_STATUSES.has(response.status) || !location) return response;
    await response.body?.cancel().catch(() => {});
    current = new URL(location, current).toString();
  }
}

function requestErrorMessage(err: unknown) {
  if (!(err instanceof Error)) return String(err);
  const cause = err.cause;
  const detail = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
  return detail && detail !== err.message ? `${err.message} (${detail})` : err.message;
}

function parseHttpUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error(`"${value}" is not a valid URL.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http and https URLs can be fetched.");
  }
  return url;
}

/** The URL behind a DuckDuckGo result link, which may be a redirect. */
function resultUrl(href: string) {
  const decoded = decodeEntities(href);
  if (!decoded) return "";
  try {
    const url = new URL(decoded, "https://duckduckgo.com");
    const target = url.searchParams.get("uddg");
    return target ? decodeURIComponent(target) : url.toString();
  } catch {
    return decoded;
  }
}

function attribute(attributes: string, name: string) {
  const match = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"|\\b${name}\\s*=\\s*'([^']*)'`, "i").exec(attributes);
  return match?.[1] ?? match?.[2] ?? "";
}

function textOf(html: string) {
  return decodeEntities(html.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

/** Reduce an HTML document to the text a reader would see. */
function htmlToText(html: string) {
  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  const text = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, " ")
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(?:br|hr)\b[^>]*>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "- ")
    .replace(
      /<\/(?:p|div|section|article|header|footer|main|nav|aside|li|ul|ol|dl|dt|dd|h[1-6]|tr|table|blockquote|pre|figure|figcaption)>/gi,
      "\n"
    )
    .replace(/<[^>]+>/g, " ");

  const readable = decodeEntities(text)
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return title ? `${textOf(title)}\n\n${readable}` : readable;
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
};

function decodeEntities(text: string) {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, entity: string) => {
    if (entity.startsWith("#")) {
      const hex = entity[1]?.toLowerCase() === "x";
      const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      return Number.isSafeInteger(code) && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function clip(text: string, max: number) {
  return text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters)` : text;
}
