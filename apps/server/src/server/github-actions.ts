// GitHub Actions through GitHub's API: which workflows a commit starts, how
// their runs went, and the part of a failed job's log that says why.
//
// No database, like `github-app.ts`: tests load this file with a fake `fetch`.
import {
  apiError,
  call,
  GitHubAppError,
  type GitHubApiToken,
  type GitHubRepositoryRef,
  type Options,
  repositoryPath,
} from "./github-app.ts";

const WORKFLOWS_DIR = ".github/workflows";
/** Workflow files read for their triggers. */
const MAX_WORKFLOW_FILES = 40;
const LOG_TIMEOUT_MS = 60_000;

/** What an excerpt of a job's log keeps before the error. */
const LOG_LINES = 100;
const LOG_CHARS = 5_000;
const LOG_LINE_CHARS = 1_000;

/** Which pushes and pull requests start a workflow. */
export type WorkflowTriggers = { push: boolean; pullRequest: boolean };

/** One run of a workflow on a commit, as GitHub lists it. */
export type WorkflowRun = {
  id: number;
  /** 1, and one more for every re-run. */
  attempt: number;
  workflowId: number;
  name: string;
  event: string;
  status: "running" | "passed" | "failed";
  /** GitHub's conclusion ("failure", "timed_out"…); null while it runs. */
  conclusion: string | null;
  url: string;
};

export type FailedJob = {
  id: number;
  name: string;
  url: string;
  /** The first step that failed, and when it ended (ISO 8601). */
  step: string | null;
  stepEndedAt: string | null;
};

/** A `GET` that answers JSON. A refusal is a problem with the token's permissions. */
async function getJson(auth: GitHubApiToken, path: string, options: Options): Promise<unknown> {
  const response = await call(path, { auth: `Bearer ${auth.token}` }, options);
  if (response.status === 404) throw notReadable("GitHub answered 404");
  if (!response.ok) {
    const error = await apiError(response);
    throw response.status === 403 && error.status === 422 ? notReadable(error.message) : error;
  }
  return response.json().catch(() => null);
}

const notReadable = (why: string) => new GitHubAppError(why.replace(/\.$/, ""), 422, "permissions");

const text = (value: unknown) => (typeof value === "string" ? value : "");
const list = (body: unknown, key: string): Record<string, unknown>[] => {
  const items = (body as Record<string, unknown> | null)?.[key];
  return Array.isArray(items) ? (items as Record<string, unknown>[]) : [];
};

// ---------------------------------------------------------------------------
// Triggers

/**
 * Whether the workflows of a commit run on pushes and on pull requests. Their
 * filters (branches, paths) aren't looked at: a trigger says a run may come.
 */
export async function workflowTriggers(
  auth: GitHubApiToken,
  request: GitHubRepositoryRef & { sha: string },
  options: Options = {}
): Promise<WorkflowTriggers> {
  const contents = (path: string) =>
    `${repositoryPath(request, `/contents/${path.split("/").map(encodeURIComponent).join("/")}`)}?ref=${encodeURIComponent(request.sha)}`;
  const response = await call(contents(WORKFLOWS_DIR), { auth: `Bearer ${auth.token}` }, options);
  // The repository has no workflows.
  if (response.status === 404) return { push: false, pullRequest: false };
  if (!response.ok) throw await apiError(response);
  const entries = await response.json().catch(() => null);
  const files = (Array.isArray(entries) ? (entries as Record<string, unknown>[]) : [])
    .map((entry) => text(entry.name))
    .filter((name) => /\.ya?ml$/i.test(name))
    .slice(0, MAX_WORKFLOW_FILES);
  const found = await Promise.all(
    files.map(async (name) => {
      const file = (await getJson(auth, contents(`${WORKFLOWS_DIR}/${name}`), options)) as {
        content?: unknown;
      } | null;
      return triggersOf(Buffer.from(text(file?.content), "base64").toString("utf8"));
    })
  );
  return {
    push: found.some((t) => t.push),
    pullRequest: found.some((t) => t.pullRequest),
  };
}

/**
 * The triggers in a workflow file's `on:`, in any of its forms: one event, a
 * list, or a mapping. Only the events' names are read, not what is nested in
 * them, so an input called "push" isn't one.
 */
export function triggersOf(source: string): WorkflowTriggers {
  const lines = source.split(/\r?\n/).map((line) => line.replace(/(^|\s)#.*$/, "").trimEnd());
  const start = lines.findIndex((line) => /^(on|"on"|'on')\s*:/.test(line));
  if (start === -1) return { push: false, pullRequest: false };
  const inline = lines[start].slice(lines[start].indexOf(":") + 1).trim();
  const rest = lines.slice(start + 1);
  // A list may start in the first column, any other key there ends `on:`.
  const end = rest.findIndex((line) => /^[^\s-]/.test(line));
  const block = (end === -1 ? rest : rest.slice(0, end)).filter((line) => line.trim());

  let events: string;
  if (inline) {
    // `on: push`, or a flow list or mapping, which may go on over more lines.
    events = /^[[{]/.test(inline) ? [inline, ...block].join(" ") : inline;
  } else {
    const indent = (line: string) => line.length - line.trimStart().length;
    const first = block.length ? indent(block[0]) : 0;
    events = block
      .filter((line) => indent(line) === first)
      .map((line) => line.trim().replace(/^-\s*/, "").replace(/:.*$/, ""))
      .join(" ");
  }
  return {
    push: /\bpush\b/.test(events),
    pullRequest: /\bpull_request(_target)?\b/.test(events),
  };
}

// ---------------------------------------------------------------------------
// Runs

const PASSED = new Set(["success", "neutral", "skipped"]);

/**
 * The workflow runs on a branch's commit, the latest of each workflow and
 * event. A run that a newer one of the same workflow replaced
 * (`cancel-in-progress`) doesn't count.
 */
export async function listWorkflowRuns(
  auth: GitHubApiToken,
  request: GitHubRepositoryRef & { sha: string; branch: string },
  options: Options = {}
): Promise<WorkflowRun[]> {
  const query = new URLSearchParams({ head_sha: request.sha, branch: request.branch, per_page: "100" });
  const body = await getJson(auth, repositoryPath(request, `/actions/runs?${query}`), options);
  const runs = list(body, "workflow_runs")
    .filter((run) => typeof run.id === "number")
    .map((run): WorkflowRun => {
      const conclusion = run.status === "completed" ? text(run.conclusion) || "unknown" : null;
      return {
        id: run.id as number,
        attempt: typeof run.run_attempt === "number" ? run.run_attempt : 1,
        workflowId: typeof run.workflow_id === "number" ? run.workflow_id : 0,
        name: text(run.name) || text(run.path) || "Workflow",
        event: text(run.event),
        status: conclusion === null ? "running" : PASSED.has(conclusion) ? "passed" : "failed",
        conclusion,
        url: text(run.html_url),
      };
    })
    .sort((a, b) => b.id - a.id);
  return runs
    .filter(
      (run, i) =>
        !runs
          .slice(0, i)
          .some(
            (newer) =>
              newer.workflowId === run.workflowId &&
              (newer.event === run.event || run.conclusion === "cancelled")
          )
    )
    .sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id);
}

/** The jobs that failed a run, in its latest attempt. */
export async function failedJobs(
  auth: GitHubApiToken,
  request: GitHubRepositoryRef & { runId: number },
  options: Options = {}
): Promise<FailedJob[]> {
  const body = await getJson(
    auth,
    repositoryPath(request, `/actions/runs/${request.runId}/jobs?filter=latest&per_page=100`),
    options
  );
  return list(body, "jobs")
    .filter(
      (job) =>
        typeof job.id === "number" &&
        job.status === "completed" &&
        // Cancelled with the run, or by a job that failed: not where it went wrong.
        !PASSED.has(text(job.conclusion)) &&
        job.conclusion !== "cancelled"
    )
    .map((job) => {
      const step = list(job, "steps").find(
        (s) => s.status === "completed" && !PASSED.has(text(s.conclusion))
      );
      return {
        id: job.id as number,
        name: text(job.name) || "job",
        url: text(job.html_url),
        step: text(step?.name) || null,
        stepEndedAt: text(step?.completed_at) || null,
      };
    });
}

// ---------------------------------------------------------------------------
// Logs

/**
 * The end of a failed step in a job's log: the lines up to its last error.
 * `until` is when the step ended; what the job logged after it (later steps,
 * cleaning up) isn't why it failed. Null when GitHub has no log.
 *
 * GitHub answers with a redirect to its log storage, which is followed here
 * without the token.
 */
export async function jobLogExcerpt(
  auth: GitHubApiToken,
  request: GitHubRepositoryRef & { jobId: number; until?: string | null },
  { fetch: fetchImpl = fetch, signal }: Options = {}
): Promise<string | null> {
  const response = await call(
    repositoryPath(request, `/actions/jobs/${request.jobId}/logs`),
    { auth: `Bearer ${auth.token}`, redirect: "manual" },
    { fetch: fetchImpl, signal }
  );
  const location = response.headers.get("location");
  await response.body?.cancel();
  if (!location) return null;
  const url = new URL(location);
  if (url.protocol !== "https:") return null;
  const timeout = AbortSignal.timeout(LOG_TIMEOUT_MS);
  const log = await fetchImpl(url, {
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!log.ok || !log.body) {
    await log.body?.cancel();
    return null;
  }
  return excerptOf(linesOf(log.body), request.until ?? null);
}

/** A response's lines, without holding all of it: logs run to many megabytes. */
async function* linesOf(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of body) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    // A line of any length is cut below; don't let one without an end grow.
    rest = lines.pop()!.slice(0, 64 * 1024);
    yield* lines;
  }
  if (rest) yield rest;
}

/** `2026-01-02T03:04:05.6789012Z `, in front of every line of a job's log. */
const TIMESTAMP = /^\uFEFF?(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d+)?Z ?/;
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

/** See `jobLogExcerpt`. Exported for its tests. */
export async function excerptOf(
  lines: AsyncIterable<string> | Iterable<string>,
  until: string | null
): Promise<string | null> {
  // Both times are in whole seconds.
  const end = until ? Date.parse(until) : Number.NaN;
  let recent: string[] = [];
  let atError: string[] | null = null;
  for await (const raw of lines) {
    const time = TIMESTAMP.exec(raw);
    if (time && Date.parse(`${time[1]}Z`) > end) break;
    const line = raw
      .slice(time?.[0].length ?? 0)
      .replace(ANSI, "")
      .replace(/^##\[(?:end)?group\]/, "")
      .trimEnd();
    const error = line.startsWith("##[error]");
    recent.push((error ? `Error: ${line.slice("##[error]".length)}` : line).slice(0, LOG_LINE_CHARS));
    if (recent.length > LOG_LINES) recent = recent.slice(-LOG_LINES);
    if (error) atError = recent.slice();
  }
  let excerpt = (atError ?? recent).join("\n").trim();
  if (excerpt.length > LOG_CHARS) {
    excerpt = excerpt.slice(-LOG_CHARS);
    excerpt = `…\n${excerpt.slice(excerpt.indexOf("\n") + 1)}`;
  }
  return excerpt || null;
}
