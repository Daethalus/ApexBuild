// The prompt a runtime sends for one run.
//
// A new SDK session (`buildPrompt`): the new message, after the earlier turns
// of the conversation as text, which every model round trip of the run sends
// again.
//
// A resumed SDK session (`buildResumePrompt`): the
// transcript an earlier run saved already holds the conversation up to
// `resume.covered`, tool calls and results included, so only the messages it
// hasn't seen go in front of the new one, with a note on what a new run does
// and doesn't keep.
//
// Subagent reports are the bulk of a manager's history: up to 20,000
// characters per subagent, five subagents per batch, a batch per wake. A
// report the manager has already acted on is kept short: its end (where the
// conclusions and the platform's merge lines are) and a pointer to
// `get_subagent`, which returns it in full. The most recent report message
// stays complete, for a turn that continues a wake that was cut off. The same
// goes for failed GitHub Actions jobs: only the latest message keeps its logs.
import type { ChatMessage } from "@apex/protocol/sessions";

import type { AgentRequest, AgentResume } from "./index.ts";

/** Characters kept from the end of each report in an older report message. */
export const OLDER_REPORT_CHARS = 2_000;

/** One report in a report message (see `reportMessage` in the backend). */
const REPORT = /(<subagent_report\b[^\n]*>\n)([\s\S]*?)(\n<\/subagent_report>)/g;

/** One job's log in a message about failed workflows (`ciFailureMessage` in the backend). */
const JOB_LOG = /(<job_log>\n)[\s\S]*?(\n<\/job_log>)/g;

/**
 * Opens the prompt of every resumed run. The transcript shows the earlier
 * runs' tool calls as if their effects were still there. Whether they are
 * depends on what the run runs in, and files that are kept are a cache that may
 * go at any time (docs/runtimes.md §5), so this is true either way.
 */
export const RESUMED_NOTE =
  "[ApexBuild: This message continues the conversation above in a new run. Your working directory is either as the last run left it, or it was set up again: then the session's repositories were cloned from their pushed branches (work a run left uncommitted is committed and pushed when it ends) and the session's files were restored, and anything else from earlier runs (installed dependencies, build output, other files) is gone. Programs that earlier runs started may have ended. Check before you rely on any of it.]";

/**
 * The text to send for `request`: its prompt, after the earlier turns in
 * `<conversation_history>`. Reports the platform wrote are marked as platform
 * messages, not user messages.
 */
export function buildPrompt(request: Pick<AgentRequest, "prompt" | "history">): string {
  const lastUser = request.history.findLastIndex((m) => m.role === "user");
  const earlier = request.history.slice(0, lastUser === -1 ? request.history.length : lastUser);
  return withHistory(earlier, request.prompt);
}

/**
 * The text to send for `request` when the runtime continues the transcript
 * in `resume`: the messages after `resume.covered` that come before the
 * prompt (reports delivered with a user's message, turns another runtime
 * answered), then the prompt. A retry continues the stopped attempt instead,
 * whose prompt the transcript already holds.
 */
export function buildResumePrompt(
  request: Pick<AgentRequest, "prompt" | "history">,
  resume: Pick<AgentResume, "covered" | "retry">
): string {
  if (resume.retry) {
    const reason = resume.retry.error?.trim().split("\n")[0];
    return [
      `[ApexBuild: Your previous attempt at the last message stopped before you finished${reason ? ` (${reason.replace(/\.$/, "")})` : ""}. The user asked you to try again. Your work so far is above: carry on from where you stopped instead of starting over, then reply to that message.]`,
      RESUMED_NOTE,
    ].join("\n\n");
  }
  const lastUser = request.history.findLastIndex((m) => m.role === "user");
  const end = lastUser === -1 ? request.history.length : lastUser;
  const missed = request.history.slice(Math.min(resume.covered, end), end);
  return `${RESUMED_NOTE}\n\n${withHistory(missed, request.prompt)}`;
}

/** `prompt` after `earlier` in `<conversation_history>`, if there is any. */
function withHistory(earlier: ChatMessage[], prompt: string): string {
  const shown = earlier.filter((m) => m.versions[0]?.trim());
  const latestReport = shown.findLast((m) => m.kind === "subagent-report");
  const latestFailure = shown.findLast((m) => m.kind === "ci-failure");
  const turns = shown.map((m) => {
    // Reports, task briefs and failed workflows come from the platform, not the user.
    const tag = m.kind ? "platform" : m.role;
    const text =
      m.kind === "subagent-report" && m !== latestReport
        ? shortenReports(m.versions[0])
        : m.kind === "ci-failure" && m !== latestFailure
          ? m.versions[0].replace(JOB_LOG, "$1[ApexBuild: this older log is left out of the history.]$2")
          : m.versions[0];
    return `<${tag}>\n${text}\n</${tag}>`;
  });
  if (!turns.length) return prompt;
  return `<conversation_history>\n${turns.join("\n")}\n</conversation_history>\n\n${prompt}`;
}

/**
 * A report message with each long report cut to its last
 * `OLDER_REPORT_CHARS` characters, starting at a line where one is near.
 */
export function shortenReports(message: string, keep = OLDER_REPORT_CHARS): string {
  return message.replace(REPORT, (whole, open: string, body: string, close: string) => {
    if (body.length <= keep) return whole;
    let tail = body.slice(-keep);
    const line = tail.indexOf("\n");
    if (line !== -1 && line < keep / 4) tail = tail.slice(line + 1);
    const id = /\bid="([^"]*)"/.exec(open)?.[1];
    const left = body.length - tail.length;
    const full = id ? `get_subagent with id "${id}" returns it in full` : "get_subagent returns it in full";
    return `${open}[ApexBuild: the first ${left} characters of this report are left out of the history; ${full}.]\n…\n${tail}${close}`;
  });
}
