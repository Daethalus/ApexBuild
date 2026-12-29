// Unit tests for the prompt runtimes build from a run's history.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ChatMessage } from "@apex/protocol/sessions";

import {
  buildPrompt,
  buildResumePrompt,
  OLDER_REPORT_CHARS,
  RESUMED_NOTE,
  shortenReports,
} from "../src/history.ts";

const message = (role: ChatMessage["role"], text: string, kind?: ChatMessage["kind"]): ChatMessage => ({
  id: Math.random().toString(36).slice(2),
  role,
  versions: [text],
  ...(kind && { kind }),
});

/** A report message shaped like the backend's `reportMessage`. */
function reportMessage(reports: { id: string; body: string }[]): string {
  const tags = reports.map(
    (r) =>
      `<subagent_report id="${r.id}" agent="worker" title="Some work" status="completed">\n${r.body}\n</subagent_report>`
  );
  return `[ApexBuild] All subagents of 1 batch you started have finished. This message comes from the platform, not the user.\n\n${tags.join("\n")}\n\nReview the reports, then continue the user's request.`;
}

/** A long report body: progress notes, then the report, then the merge lines. */
function longBody(label: string): string {
  const notes = Array.from({ length: 400 }, (_, i) => `Progress note ${i} for ${label}.`).join("\n");
  return `${notes}\n\n## Report ${label}\nAll tests pass.\n\nBranches (ApexBuild):\n- apexagent: apex/${label} was merged into your branch.`;
}

test("a first message is sent as is", () => {
  assert.equal(buildPrompt({ prompt: "Hello", history: [message("user", "Hello")] }), "Hello");
});

test("earlier turns go in front of the new message, the platform's reports as platform turns", () => {
  const history = [
    message("user", "Do it"),
    message("assistant", "Started a worker."),
    message("user", reportMessage([{ id: "a1", body: "Done." }]), "subagent-report"),
    message("assistant", "Reviewed it."),
    message("user", "Thanks"),
  ];
  const prompt = buildPrompt({ prompt: "Thanks", history });
  assert.equal(
    prompt,
    `<conversation_history>\n<user>\nDo it\n</user>\n<assistant>\nStarted a worker.\n</assistant>\n<platform>\n${reportMessage([{ id: "a1", body: "Done." }])}\n</platform>\n<assistant>\nReviewed it.\n</assistant>\n</conversation_history>\n\nThanks`
  );
});

test("empty turns are left out", () => {
  const history = [message("user", "One"), message("assistant", "  "), message("user", "Two")];
  assert.equal(
    buildPrompt({ prompt: "Two", history }),
    "<conversation_history>\n<user>\nOne\n</user>\n</conversation_history>\n\nTwo"
  );
});

test("older report messages keep the end of each long report, the latest stays whole", () => {
  const first = reportMessage([
    { id: "old-1", body: longBody("old-1") },
    { id: "old-2", body: "Short report." },
  ]);
  const second = reportMessage([{ id: "new-1", body: longBody("new-1") }]);
  const history = [
    message("user", "Build it"),
    message("assistant", "Started two workers."),
    message("user", first, "subagent-report"),
    message("assistant", "Started one more."),
    message("user", second, "subagent-report"),
    message("assistant", "Looked at it."),
    message("user", "Continue"),
  ];
  const prompt = buildPrompt({ prompt: "Continue", history });

  // The latest report message is complete.
  assert.ok(prompt.includes(second));
  // The older one is shortened: its long report keeps the conclusion and the
  // merge lines, says how to get the rest, and loses the early notes.
  assert.ok(!prompt.includes(first));
  assert.ok(prompt.includes("## Report old-1\nAll tests pass."));
  assert.ok(prompt.includes("- apexagent: apex/old-1 was merged into your branch."));
  assert.ok(prompt.includes('get_subagent with id "old-1" returns it in full'));
  assert.ok(!prompt.includes("Progress note 0 for old-1."));
  // A short report in the same message is untouched.
  assert.ok(prompt.includes(`status="completed">\nShort report.\n</subagent_report>`));
  // The framing of the shortened message survives.
  assert.ok(prompt.includes("Review the reports, then continue the user's request."));
  assert.ok(prompt.length < first.length + second.length);
});

test("the current report (the run's prompt) is never shortened", () => {
  const current = reportMessage([{ id: "now", body: longBody("now") }]);
  const history = [
    message("user", "Build it"),
    message("assistant", "Started a worker."),
    message("user", current, "subagent-report"),
  ];
  assert.equal(
    buildPrompt({ prompt: current, history }),
    `<conversation_history>\n<user>\nBuild it\n</user>\n<assistant>\nStarted a worker.\n</assistant>\n</conversation_history>\n\n${current}`
  );
});

test("a shortened report starts at a line and stays within the limit", () => {
  const body = longBody("x");
  const shortened = shortenReports(reportMessage([{ id: "x", body }]));
  const kept = /\]\n…\n([\s\S]*?)\n<\/subagent_report>/.exec(shortened)?.[1] ?? "";
  assert.ok(kept.length <= OLDER_REPORT_CHARS);
  assert.ok(kept.length > OLDER_REPORT_CHARS / 2);
  assert.ok(body.endsWith(kept));
  assert.ok(body[body.length - kept.length - 1] === "\n");
  const left = Number(/the first (\d+) characters/.exec(shortened)?.[1]);
  assert.equal(left + kept.length, body.length);
});

test("text outside report tags is left alone", () => {
  const text = "No reports here.\n<subagent_report id=\"x\">no newline framing</subagent_report>";
  assert.equal(shortenReports(text, 5), text);
});

test("a resumed run sends only the messages its transcript doesn't hold", () => {
  const report = reportMessage([{ id: "a1", body: "Done." }]);
  const history = [
    message("user", "Do it"),
    message("assistant", "Started a worker."),
    message("user", report, "subagent-report"),
    message("user", "Thanks"),
  ];
  // The transcript holds the first two; the report came with the user's message.
  assert.equal(
    buildResumePrompt({ prompt: "Thanks", history }, { covered: 2 }),
    `${RESUMED_NOTE}\n\n<conversation_history>\n<platform>\n${report}\n</platform>\n</conversation_history>\n\nThanks`
  );
  // Only the prompt is new.
  assert.equal(
    buildResumePrompt({ prompt: "Thanks", history: [...history.slice(0, 2), history[3]] }, { covered: 2 }),
    `${RESUMED_NOTE}\n\nThanks`
  );
});

test("a retry continues the stopped attempt instead of repeating the prompt", () => {
  const history = [message("user", "Do it")];
  const prompt = buildResumePrompt(
    { prompt: "Do it", history },
    { covered: 1, retry: { error: "429 rate limited.\nDetails" } }
  );
  assert.ok(prompt.startsWith("[ApexBuild: Your previous attempt at the last message stopped before you finished (429 rate limited)."));
  assert.ok(prompt.endsWith(RESUMED_NOTE));
  assert.ok(!prompt.includes("Details"));
  assert.ok(!prompt.includes("Do it"));
});

test("only the latest message about failed workflows keeps its logs", () => {
  const failure = (log: string) =>
    `[ApexBuild] GitHub Actions failed.\n\n<ci_failure workflow="CI">\nJob "test" failed\n<job_log>\n${log}\n</job_log>\n</ci_failure>\n\nFix it.`;
  const history = [
    message("user", failure("first error\nmore of it"), "ci-failure"),
    message("assistant", "Fixed the first."),
    message("user", failure("second error"), "ci-failure"),
    message("assistant", "Fixed the second."),
    message("user", "Thanks"),
  ];
  const prompt = buildPrompt({ prompt: "Thanks", history });
  assert.doesNotMatch(prompt, /first error|more of it/);
  assert.match(prompt, /Job "test" failed\n<job_log>\n\[ApexBuild: this older log is left out of the history\.\]\n<\/job_log>/);
  assert.match(prompt, /<job_log>\nsecond error\n<\/job_log>/);
  assert.equal(prompt.match(/<platform>/g)?.length, 2);
});
