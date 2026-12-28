// Masks secret values in what a run sends out: its events, tool results,
// logs, issues and the SDK transcript it saves. It is the second line of
// defense: commands don't inherit model credentials (`@apex/agent/credentials`),
// but an agent without a sandbox can still find them, and it is meant to see
// the workspace's own variables.
//
// Two kinds of values:
// - A secret (a workspace variable, or any other value) is masked where all of
//   it appears: as it is, JSON-escaped up to three times (JSON inside JSON),
//   URL-encoded, or in base64, also in the middle of a longer base64 text.
// - A model credential is long and random, so 16 characters in a row of it are
//   enough, in any of those forms. That also catches a value cut off by a
//   length limit or wrapped over several lines. A credential that is a JSON
//   document (Codex's auth.json) counts as the tokens inside it.
//
// What it can't recognise: other encodings (hex, gzip, reversed), pieces under
// 16 characters, and text put between the characters.
import type { RunnerEventBody } from "@apex/protocol/runner";
import type { AgentSession, ChatTool } from "@apex/protocol/sessions";

const MASK = "***";
/** A piece of a credential this long is masked. */
const MIN_PIECE = 16;
/** The credentials' forms are indexed by every run of this many characters. */
const GRAM = 12;
/** Looking at every such position in a text still finds each piece of `MIN_PIECE`. */
const STEP = MIN_PIECE - GRAM + 1;
/** A shorter value is only masked as it is: its base64 would match ordinary text. */
const MIN_ENCODED = 8;
/** What a line break inside a value may look like, also in (nested) JSON or after a `\`. */
const BREAK = /(?:\\[nrt]?|\s)+/y;
const MAX_BREAK = 64;
/** After a break the value has to go on with this many characters, not just share one. */
const AFTER_BREAK = 4;

/** Whole values to find, in every form. */
let exact: string[] = [];
/** The ones among them that are model credentials. */
let credentials: string[] = [];
/** The credentials' forms, and where each run of `GRAM` characters is in them. */
let pieces: string[] = [];
let grams = new Map<string, { form: number; at: number }[]>();

/** `value` in base64 wherever it starts in the encoded bytes, without the characters its neighbours change. */
function base64Forms(value: string): string[] {
  const bytes = Buffer.from(value, "utf8");
  const forms: string[] = [];
  for (const before of [0, 1, 2]) {
    const encoded = Buffer.concat([Buffer.alloc(before), bytes]).toString("base64");
    const form = encoded.slice(Math.ceil((before * 8) / 6), Math.floor(((before + bytes.length) * 8) / 6));
    forms.push(form, form.replaceAll("+", "-").replaceAll("/", "_"));
  }
  return forms;
}

function encodedForms(value: string): string[] {
  if (value.length < MIN_ENCODED) return [];
  let url: string;
  try {
    url = encodeURIComponent(value);
  } catch {
    return base64Forms(value); // half a surrogate pair
  }
  const strict = url.replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  const urls = [url, strict, strict.replaceAll("%20", "+")];
  return [
    ...urls,
    ...urls.map((form) => form.replace(/%[0-9A-F]{2}/g, (code) => code.toLowerCase())),
    ...base64Forms(value),
  ];
}

function jsonForms(value: string): string[] {
  const forms: string[] = [];
  for (let form = value, depth = 0; depth < 3; depth++) {
    form = JSON.stringify(form).slice(1, -1);
    forms.push(form);
  }
  return forms;
}

const formsOf = (values: string[]): string[] =>
  values
    .filter((value) => value.length > 0)
    .flatMap((value) => [value, ...jsonForms(value), ...encodedForms(value)]);

function addPieces(credential: string) {
  // Line breaks are skipped in the text, so they aren't in the form either.
  const token = credential.replace(/\s+/g, "");
  for (const form of new Set([token, ...encodedForms(token)])) {
    if (form.length < MIN_PIECE || pieces.includes(form)) continue;
    const index = pieces.push(form) - 1;
    for (let at = 0; at + GRAM <= form.length; at++) {
      const gram = form.slice(at, at + GRAM);
      const found = grams.get(gram);
      if (!found) grams.set(gram, [{ form: index, at }]);
      else if (found.length < 8) found.push({ form: index, at });
    }
  }
}

/** Names of a JSON document's fields that hold a credential. */
const SECRET_FIELD = /token|key|secret|password|credential|^(access|refresh)$/i;

/** The credentials inside `value` when it is a JSON document (`access_token`, …), else none. */
function credentialsIn(value: string): string[] {
  if (!/^\s*[{[]/.test(value)) return [];
  const found: string[] = [];
  const visit = (node: unknown, field: string) => {
    if (typeof node === "string") {
      if (node.length >= MIN_PIECE && SECRET_FIELD.test(field)) found.push(node);
    } else if (Array.isArray(node)) {
      for (const item of node) visit(item, field);
    } else if (node && typeof node === "object") {
      for (const [name, item] of Object.entries(node)) visit(item, name);
    }
  };
  try {
    visit(JSON.parse(value), "");
  } catch {
    // Not JSON after all.
  }
  return found;
}

/** Replace the values to mask. */
export function setRedactionValues(secrets: Iterable<string>, modelCredentials: Iterable<string> = []): void {
  credentials = [];
  pieces = [];
  grams = new Map();
  exact = [...new Set(formsOf([...secrets].filter((value) => typeof value === "string")))];
  for (const credential of modelCredentials) addCredential(credential);
}

/** Mask one more model credential, such as one a runtime just refreshed. Earlier ones stay masked. */
export function addCredential(value: string): void {
  const credential = value.trim();
  if (!credential) return;
  const inside = credentialsIn(credential);
  const forms = formsOf([credential, ...inside]);
  credentials = [...new Set([...credentials, ...forms])];
  exact = [...new Set([...exact, ...forms])];
  for (const token of inside.length || /^[{[]/.test(credential) ? inside : [credential]) addPieces(token);
}

type Span = { start: number; end: number };

/** The length of the line break in `text` at `at`; 0 when there is none. */
function breakAfter(text: string, at: number): number {
  BREAK.lastIndex = at;
  return Math.min(BREAK.exec(text)?.[0].length ?? 0, MAX_BREAK);
}

/** The length of the line break in `text` that ends at `at`. */
function breakBefore(text: string, at: number): number {
  const from = Math.max(0, at - MAX_BREAK);
  return /(?:\\[nrt]?|\s)+$/.exec(text.slice(from, at))?.[0].length ?? 0;
}

/** The piece of `form` in `text` around a match of `GRAM` characters, across line breaks. */
function pieceAround(text: string, form: string, textAt: number, formAt: number): Span & { length: number } {
  let end = textAt + GRAM;
  let to = formAt + GRAM;
  while (to < form.length) {
    if (text[end] === form[to]) {
      end++;
      to++;
      continue;
    }
    const skip = breakAfter(text, end);
    if (!skip || !text.startsWith(form.slice(to, to + AFTER_BREAK), end + skip)) break;
    end += skip;
  }
  let start = textAt;
  let from = formAt;
  while (from > 0) {
    if (start > 0 && text[start - 1] === form[from - 1]) {
      start--;
      from--;
      continue;
    }
    const skip = breakBefore(text, start);
    if (!skip || !text.slice(0, start - skip).endsWith(form.slice(Math.max(0, from - AFTER_BREAK), from))) break;
    start -= skip;
  }
  return { start, end, length: to - from };
}

/** Where `text` has something to mask, in order, without overlaps. */
function findSecrets(text: string, values = exact): Span[] {
  const spans: Span[] = [];
  for (const value of values) {
    for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + value.length)) {
      spans.push({ start: at, end: at + value.length });
    }
  }
  if (grams.size) {
    for (let at = 0; at + GRAM <= text.length; ) {
      let next = at + STEP;
      for (const { form, at: formAt } of grams.get(text.slice(at, at + GRAM)) ?? []) {
        const piece = pieceAround(text, pieces[form], at, formAt);
        if (piece.length < MIN_PIECE) continue;
        spans.push(piece);
        next = Math.max(next, piece.end);
      }
      at = next;
    }
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Span[] = [];
  for (const { start, end } of spans) {
    const last = merged.at(-1);
    if (last && start < last.end) last.end = Math.max(last.end, end);
    else merged.push({ start, end });
  }
  return merged;
}

function mask(text: string, spans: Span[]): string {
  let out = "";
  let from = 0;
  for (const { start, end } of spans) {
    out += text.slice(from, start) + MASK;
    from = end;
  }
  return out + text.slice(from);
}

/** `text` from `from` to `to`, masked; a value may begin before `from`. */
function maskBetween(text: string, from: number, to: number, spans: Span[]): string {
  const inside = spans
    .filter(({ end }) => end > from && end <= to)
    .map(({ start, end }) => ({ start: Math.max(start - from, 0), end: end - from }));
  return mask(text.slice(from, to), inside);
}

export function redactText(text: string): string {
  const spans = findSecrets(text);
  return spans.length ? mask(text, spans) : text;
}

/** Mask model credentials only: the workspace's variables may be meant for whoever gets the text. */
const redactCredentials = (text: string): string => mask(text, findSecrets(text, credentials));

/** What the agent passes to a platform tool, which may show it to others or store it. */
export const redactToolInput = (input: Record<string, unknown>): Record<string, unknown> =>
  redactDeep(input, redactCredentials);

/** One line of a JSON transcript, which stays JSON whatever is masked in it. */
export function redactJsonLine(line: string): string {
  const safe = redactText(line);
  if (safe === line) return line;
  try {
    // Only inside the strings: a short value ("1", say) also matches numbers.
    return JSON.stringify(redactDeep(JSON.parse(line)));
  } catch {
    return safe;
  }
}

/**
 * Masks text that arrives in pieces, which may split a value anywhere. The end
 * of the text is held back for as long as it could be the start of a value;
 * `flush` gives it out once nothing follows. At the end of a block
 * (`blockEnd`) it is given out too, but remembered: a value that the next
 * push completes is still masked from there on.
 */
export class StreamRedactor {
  #held = "";
  /** Given out at the end of a block, and still the possible start of a value. */
  #shown = "";

  push(delta: string): string {
    const from = this.#shown.length;
    const text = this.#shown + this.#held + delta;
    const spans = findSecrets(text);
    let cut = text.length - heldLength(text);
    // A value that ends the text may go on (a longer one, or a wrapped line),
    // and one the cut falls into is masked in one go.
    for (const { start, end } of spans) {
      const skip = breakAfter(text, end);
      const last = text.length - end - skip < (skip ? AFTER_BREAK : 1);
      if (start < cut && (end > cut || last)) cut = start;
    }
    cut = Math.max(cut, from);
    this.#held = text.slice(cut);
    if (cut > from) this.#shown = "";
    return maskBetween(text, from, cut, spans);
  }

  flush({ blockEnd = false } = {}): string {
    const from = this.#shown.length;
    const text = this.#shown + this.#held;
    this.#held = "";
    this.#shown = blockEnd ? text : "";
    return maskBetween(text, from, text.length, findSecrets(text));
  }
}

/** How much of the end of `text` could be the beginning of something to mask. */
function heldLength(text: string): number {
  let held = 0;
  for (const value of exact) {
    for (let length = Math.min(value.length - 1, text.length); length > held; length--) {
      if (text.charCodeAt(text.length - length) === value.charCodeAt(0) && value.startsWith(text.slice(-length))) {
        held = length;
      }
    }
  }
  // A piece of a credential may start anywhere in it.
  for (const form of pieces) {
    while (held < Math.min(MIN_PIECE - 1, text.length) && form.includes(text.slice(-(held + 1)))) held++;
  }
  return held;
}

/** Redact strings inside a JSON-like value (tool inputs and outputs), and long field names. */
export function redactDeep<T>(value: T, redact = redactText): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, redact)) as T;
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key.length < MIN_PIECE ? key : redact(key)] = redactDeep(item, redact);
    }
    return out as T;
  }
  return value;
}
function redactTool(tool: ChatTool): ChatTool {
  return {
    ...tool,
    input: redactDeep(tool.input),
    ...(tool.output !== undefined && { output: redactDeep(tool.output) }),
    ...(tool.errorText !== undefined && { errorText: redactText(tool.errorText) }),
  };
}

function redactAgent(agent: AgentSession): AgentSession {
  return {
    ...agent,
    manager: { ...agent.manager, step: redactText(agent.manager.step) },
    ...(agent.branch && {
      branch: {
        ...agent.branch,
        lastCommit: {
          ...agent.branch.lastCommit,
          message: redactText(agent.branch.lastCommit.message),
        },
      },
    }),
  };
}

/** Mask every human-readable field of one runner event before it is sent or stored. */
export function redactEvent<T extends RunnerEventBody>(event: T): T {
  let safe: RunnerEventBody = event;
  switch (event.type) {
    case "text-delta":
    case "reasoning-delta":
      safe = { ...event, delta: redactText(event.delta) };
      break;
    case "tool-updated":
      safe = { ...event, tool: redactTool(event.tool) };
      break;
    case "agent-updated":
      safe = { ...event, agent: redactAgent(event.agent) };
      break;
    case "message-start":
      safe = {
        ...event,
        ...(event.sources && {
          sources: event.sources.map((source) => ({
            title: redactText(source.title),
            href: redactText(source.href),
          })),
        }),
      };
      break;
    case "session-title":
      safe = { ...event, title: redactText(event.title) };
      break;
    case "run-finished":
      safe = {
        ...event,
        ...(event.error !== undefined && { error: redactText(event.error) }),
        ...(event.workspace?.dirty && {
          workspace: {
            ...event.workspace,
            dirty: event.workspace.dirty.map((entry) => ({ ...entry, path: redactText(entry.path) })),
          },
        }),
      };
      break;
  }
  return safe as T;
}
