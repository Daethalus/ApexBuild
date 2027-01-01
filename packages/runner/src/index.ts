// ApexBuild runner: runs one agent turn for one run, reports it to the
// backend, then exits. A short-lived process; it only makes outbound requests
// to the backend and is never reached by browsers. The job can also be a model check: report the runtimes' models once, then exit.
// Started as `model-usage <provider>` it does neither, but reads a plan's
// limits for the desktop app's server (`computer-usage.ts`).
//
// Environment (set by the worker's sandbox provider):
//   APEX_BACKEND_URL  base URL of the backend, e.g. http://localhost:3000
//   APEX_RUN_ID       the run (or model check) to execute
//   APEX_RUN_TOKEN_STDIN=1  the run-scoped credential for the runner API
//                     comes on stdin (how the provider starts runners). Then
//                     any APEX_RUN_TOKEN in the environment is ignored.
//   APEX_RUN_TOKEN    the credential, for starting a runner by hand
//   APEX_AGENT_WORKDIR directory the agents work in (default: a scratch
//                     directory that is deleted after the run)
//   APEX_REPOSITORY_COPIES where the worker's copies of repositories are, for
//                     clones to borrow from (default: there are none)
//   APEX_PREPARED_WORKSPACE where the workspace's image has repositories ready,
//                     with their build output, for new clones to start from
//                     (default: there are none)
//   ANTHROPIC_API_KEY and other model credentials, read by the agent
//                     runtimes (the local provider passes the worker's). A
//                     workspace's own (Settings → Model secrets) come with
//                     the assignment and replace these per provider.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type {
  Agent,
  AgentContext,
  AgentOutcome,
  AgentRequest,
  AgentResume,
} from "@apex/agent";
import { dropElectronRunAsNode } from "@apex/agent/node";
import type { RunnerEventBody } from "@apex/protocol/runner";

import {
  Backend,
  currentOutage,
  errorMessage,
  EventReporter,
  onBackendOutageEnded,
} from "./backend.ts";
import { runModelCheck, startModelReporter } from "./catalog.ts";
import { runComputerUsage } from "./computer-usage.ts";
import { confinementFor, GUARDED_ADVICE } from "./confinement.ts";
import { runChain, runtimeLabel } from "./chain.ts";
import { missingFilesNote, restoreFiles, sendFileTool } from "./files.ts";
import { HealthMonitor, oomKillCount } from "./health.ts";
import { fatal, log } from "./log.ts";
import { AgentTracker, ReplyWriter } from "./output.ts";
import { platformTools } from "./platform-tools.ts";
import { borrowedCopies } from "./git/copies.ts";
import { GitWorkspace } from "./git/workspace.ts";
import { applyEnvironmentVariables } from "./environment-variables.ts";
import { requestEndpoint } from "./model-endpoints.ts";
import { applyModelSecrets, knownCredentials, useModelSecret } from "./model-secrets.ts";
import { addCredential, redactEvent, redactJsonLine, setRedactionValues } from "./redact.ts";
// The agent implementations ("runtimes") the runner can run.
import { loadRuntime, preloadRuntimes } from "./runtimes.ts";
import { startTitling, TITLE_GRACE_MS } from "./title.ts";
import { reportFatalSignals, RUNNER_TITLE, ToolActivity } from "./signals.ts";
import { Steering } from "./steering.ts";
import { canContinueWith, restoreTranscript, transcriptDir, TranscriptSync } from "./transcript.ts";
import { hasEarlierFiles, workdirNote } from "./workdir.ts";
import { workspaceState } from "./workspace-state.ts";

// First thing: under Electron this process is Node only because of an
// environment variable, which no command the agent runs may inherit.
dropElectronRunAsNode();

// Then rename this process, before the agent runs a command. The
// agent's tools run beside the runner, as the same user, and a `pkill -f
// src/index.ts` meant for this repository's server used to match `node
// …/runner/src/index.ts` too and end the run. On Linux this replaces the command line in /proc and the
// process name; `process.argv` keeps the real arguments. Not on Windows,
// where it would retitle the console window the runner shares.
if (process.platform !== "win32") process.title = RUNNER_TITLE;

type StopReason = "cancel" | "closed";

/**
 * Where issues go once the run token is known, and the
 * machine's health to attach to them.
 */
let issues: { backend: Backend; health: HealthMonitor } | undefined;

/** Report an issue with a fresh health snapshot. Best effort, never throws. */
async function reportIssue(
  kind: string,
  message: string,
  details: Record<string, unknown> = {},
  windowMs?: number
): Promise<void> {
  if (!issues) return;
  const health = await issues.health.snapshot().catch(() => undefined);
  await issues.backend.reportIssue(
    { kind, message, details: { ...details, ...(health && { health }) } },
    windowMs
  );
}

/**
 * Fail the process, after a short try at reporting why: the worker only sees
 * the last stderr line, the run issue gets the stack.
 */
function fatalWithReport(err: unknown): void {
  const message = errorMessage(err);
  const stack = err instanceof Error ? err.stack : undefined;
  // Twice (an exception while reporting one) means: just go.
  if (fatalReporting) fatal(message);
  fatalReporting = true;
  // At most 5 s: one attempt alone may take the request timeout.
  void Promise.race([
    reportIssue("fatal", `The runner crashed: ${message}`, { stack }, 3_000),
    new Promise((resolve) => setTimeout(resolve, 5_000).unref()),
  ]).finally(() => fatal(message));
}
let fatalReporting = false;

process.on("uncaughtException", fatalWithReport);
process.on("unhandledRejection", fatalWithReport);

/**
 * The agent's tool calls, running and recent, for the report below: a signal
 * that ends the runner usually comes from a command the agent ran.
 */
const toolActivity = new ToolActivity();
reportFatalSignals({
  activity: toolActivity,
  report: ({ summary, details }) => reportIssue("runner_signaled", summary, details, 2_000),
  log,
});

function requireEnv(name: string) {
  const value = process.env[name];
  if (!value) fatal(`${name} is not set.`);
  return value;
}

/** The run token the launcher wrote to stdin (it ends the stream right after). */
async function readStdinToken(): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  const token = Buffer.concat(chunks).toString("utf8").trim();
  return token || undefined;
}

/**
 * The run token: from stdin when the provider says so, so a stale
 * APEX_RUN_TOKEN in the environment can never win, else the environment.
 */
async function runToken(): Promise<string> {
  const fromStdin = process.env.APEX_RUN_TOKEN_STDIN === "1";
  const token = fromStdin
    ? await readStdinToken()
    : process.env.APEX_RUN_TOKEN?.trim() || undefined;
  // Keep the token out of reach of the agent and its subprocesses.
  delete process.env.APEX_RUN_TOKEN;
  delete process.env.APEX_RUN_TOKEN_STDIN;
  if (!token) fatal(fromStdin ? "No run token on stdin." : "APEX_RUN_TOKEN is not set.");
  return token;
}

async function main() {
  const backendUrl = requireEnv("APEX_BACKEND_URL");
  const runId = requireEnv("APEX_RUN_ID");
  const token = await runToken();
  const backend = new Backend(backendUrl, runId, token);
  // From here on, what goes wrong is reported, with the machine's state.
  let workdirForHealth: string | undefined;
  const health = new HealthMonitor({ workdir: () => workdirForHealth });
  issues = { backend, health };
  onBackendOutageEnded((outage) => {
    // A blip of a retry or two is normal; a few seconds is worth knowing.
    if (outage.seconds < 5) return;
    void reportIssue(
      "backend_unreachable",
      `The backend was unreachable for ${outage.seconds} s: ${outage.lastError}`,
      { startedAt: outage.startedAt.toISOString(), seconds: outage.seconds, lastError: outage.lastError }
    );
  });

  // Before the job: its lease is short, loading is slow in a fresh sandbox.
  const loadStarted = Date.now();
  await preloadRuntimes();
  log(`Loaded the runtimes in ${Date.now() - loadStarted} ms.`);

  const assigned = await backend.getJob();
  if (!assigned) {
    log(`Run ${runId} is no longer active; exiting.`);
    return;
  }
  // A model check runs no agent: it only reports the runtimes' models.
  if ("discovery" in assigned) {
    setRedactionValues([], [
      token,
      ...(await knownCredentials(assigned.discovery.modelSecrets)),
      ...(assigned.discovery.modelEndpoints ?? []).map(({ apiKey }) => apiKey),
    ]);
    await runModelCheck(backend, assigned.discovery);
    return;
  }
  const job = assigned.assignment;
  /** The user's secrets to try each runtime with, best first. */
  const choices = job.secretChoices ?? [];
  const endpoints = job.modelEndpoints ?? [];
  // Mask the run's secret values in everything the runner logs or sends.
  setRedactionValues(Object.values(job.environmentVariables ?? {}), [
    token,
    ...(await knownCredentials(job.modelSecrets)),
    ...choices.flat().map(({ value }) => value),
    ...endpoints.map(({ apiKey }) => apiKey),
  ]);
  // The workspace's environment variables, before the model credentials and
  // before any runtime reads the environment.
  const envNames = applyEnvironmentVariables(job.environmentVariables);
  if (envNames.length) log(`Using the workspace's environment variables: ${envNames.join(", ")}.`);
  // The workspace's model credentials, before discovery or a runtime reads the environment.
  const secrets = applyModelSecrets(job.modelSecrets);
  if (secrets.length) log(`Using the session user's ${secrets.join(", ")}.`);
  // Start model discovery alongside the run: it must not delay the reply.
  const stopModelReporter = startModelReporter(backend, endpoints);
  const confinement = confinementFor(job);
  const guardedAdvice = confinement === "workdir" && job.fullAccessOffered === true ? GUARDED_ADVICE : undefined;
  log(
    `Run ${runId}: agent "${job.agent.name}" (${job.agent.runtimes
      .map((r) => `${r.id}/${r.model.id}${r.thinking ? ` (${r.thinking})` : ""}`)
      .join(" → ")}), confinement ${confinement}.`
  );
  const sharedWorkdir = process.env.APEX_AGENT_WORKDIR?.trim();
  if (sharedWorkdir) log(`Agents work in ${path.resolve(sharedWorkdir)}.`);
  // One working directory for the whole run (not per runtime attempt): the
  // restored clones must still be there when the agent starts.
  const { dir: workdir, scratch } = await agentWorkdir();
  workdirForHealth = workdir;
  const keptFiles = await hasEarlierFiles(workdir);
  const oomKillsAtStart = await oomKillCount();

  let stopReason: StopReason | undefined;
  const stop = new AbortController();
  const stopWith = (reason: StopReason) => {
    if (stopReason) return;
    stopReason = reason;
    log(`Stopping the agent (${reason}).`);
    stop.abort();
  };

  /** The runner sent `run-finished`: a `closed` after that is the normal end. */
  let finishedSent = false;
  const reporter: EventReporter = new EventReporter(backend, {
    onResponse: (res) => {
      if (res.cancelRequested) stopWith("cancel");
    },
    onClosed: (why) => {
      const unexpected = !finishedSent && !stopReason;
      stopWith("closed");
      if (!unexpected) return;
      // The backend gave up on this run while the runner was still working,
      // or the runner gave up on the backend: the run issue says the runner
      // was alive, and what it saw.
      const accepted = reporter.lastAcceptedAt;
      const details = {
        lastAcceptedAt: accepted?.toISOString() ?? null,
        secondsSinceAccepted: accepted
          ? Math.round((Date.now() - accepted.getTime()) / 1000)
          : null,
        replyStarted: reply.started,
        outage: currentOutage() ?? null,
      };
      if (why.gaveUp) {
        void reportIssue("backend_lost", `The runner gave up on the backend: ${why.gaveUp}`, details);
      } else {
        void reportIssue(
          "run_closed",
          "The backend closed the run while the runner was still working.",
          details
        );
      }
    },
    health: () => health.snapshot(),
  });
  // What the user writes for the agent while it works. The first may come before
  // the agent starts: it gets them as soon as it does.
  const steering = new Steering({
    restore: (files) => restoreFiles({ files, workdir, backend, log, signal: stop.signal }),
    log,
  });
  const commands = new AbortController();
  void backend.listenForCommands((command) => {
    if (command.type === "cancel") stopWith("cancel");
    else if (command.type === "message") steering.receive(command.message);
  }, commands.signal);

  const emit = (event: RunnerEventBody) => {
    const safe = redactEvent(event);
    toolActivity.observe(safe);
    if (safe.type === "run-finished") finishedSent = true;
    reporter.send(safe);
  };
  const tracker = new AgentTracker(job.agent.name, emit);
  /** The current attempt's reply; each runtime tried starts a fresh one. */
  let reply = new ReplyWriter(emit, (id) => steering.read(id));
  // Nothing the agent produces after a stop is reported.
  stop.signal.addEventListener("abort", () => reply.finish(), { once: true });
  emit({ type: "run-started" });

  // Restore the session's repositories before the agent starts. A failure to
  // restore one doesn't fail the run: the agent is told and can try another.
  const gitWorkspace = job.git
    ? await GitWorkspace.create({
        workdir,
        runId,
        agentName: job.agent.name,
        git: job.git,
        backend,
        onStep: (step) => tracker.update({ step }),
        log,
      })
    : undefined;
  await gitWorkspace?.restore(stop.signal);
  const gitTools = gitWorkspace?.tools() ?? [];
  // Then the session's files, into ./attachments/. One that fails is skipped
  // and the agent is told.
  const { missing } = await restoreFiles({
    files: job.files ?? [],
    workdir,
    backend,
    onStep: (step) => tracker.update({ step }),
    log,
    signal: stop.signal,
  });
  // The SDK session an earlier run of the session saved, to continue instead
  // of starting over from the text history.
  const transcripts = await transcriptDir();
  if (job.resume) tracker.update({ step: "Loading the saved session" });
  const resumeFile = await restoreTranscript({
    resume: job.resume,
    dir: transcripts,
    backend,
    log,
    signal: stop.signal,
  });
  // This run's own, saved as it goes and once it is done. Nothing is saved
  // before the reply starts: a run that fails up front leaves nothing worth
  // continuing, and the next run continues the one this run continued.
  const transcript = new TranscriptSync({
    dir: transcripts,
    backend,
    log,
    worthSaving: () => reply.started,
    redact: redactJsonLine,
  });
  const fileTools = [
    sendFileTool({
      workdir,
      confinement,
      backend,
      attach: (file) => reply.attach(file.id),
      // Directors attach files to their reply like managers; only workers report to a manager.
      role: job.role === "worker" ? "worker" : "manager",
    }),
  ];
  const environment = [
    job.environment ?? "",
    workdirNote(keptFiles, job.history, job.filesOutdated),
    gitWorkspace?.environmentNote() ?? "",
    missingFilesNote(missing),
  ]
    .filter(Boolean)
    .join("\n\n");

  // Only secrets this run was given come back; a credential from the
  // runner's own environment isn't the user's to change.
  const secretIds = new Map(choices.flat().map(({ id, value }) => [value, id]));
  const saveSecret = async (name: string, value: string, previous: string) => {
    addCredential(value);
    const id = secretIds.get(previous);
    if (!id && !(job.modelSecrets && Object.hasOwn(job.modelSecrets, name))) return;
    if (id) secretIds.set(value, id);
    if (await backend.saveModelSecret(name, value, id)) {
      log(`Saved the refreshed ${name}.`);
    } else {
      log(`The backend didn't accept the refreshed ${name}.`);
    }
  };

  // The session's title, written while the reply is: the sidebar shows it
  // as soon as it arrives.
  const titling = job.generateTitle
    ? startTitling(job.agent.runtimes, job.prompt, {
        sessionId: job.sessionId,
        load: loadRuntime,
        log,
        saveSecret,
        secret: (index) => choices[index]?.[0],
        report: (title) => emit({ type: "session-title", title }),
      })
    : undefined;
  stop.signal.addEventListener("abort", () => titling?.cancel(), { once: true });

  const outcome = await runChain(job.agent.runtimes, {
    load: loadRuntime,
    confinement,
    guardedAdvice,
    secrets: (index) => choices[index] ?? [],
    run: async (agent, runtime, secret) => {
      const endpoint = requestEndpoint(runtime, secret, job.sessionId);
      if (endpoint && "error" in endpoint) {
        return { outcome: { status: "failed", error: endpoint.error }, started: false };
      }
      if (secret) {
        // An endpoint's key goes with the request, not into the environment.
        if (!secret.endpoint) useModelSecret(secret);
        log(`${runtimeLabel(runtime)} uses the model secret "${secret.label}" (${secret.name}).`);
      }
      reply = new ReplyWriter(emit, (id) => steering.read(id));
      tracker.beginAttempt();
      // Stopped while the runtime was loading: the abort listener closed the old reply.
      if (stop.signal.aborted) reply.finish();
      await transcript.begin(runtime.id, secret?.id);
      // Only the runtime that wrote a transcript can read it, and sometimes
      // only with the same account; otherwise it starts a new session.
      const resume: AgentResume | undefined =
        resumeFile && job.resume?.runtime === runtime.id && canContinueWith(job.resume, secret)
          ? {
              transcript: resumeFile,
              covered: job.resume.covered,
              ...(job.resume.retry && { retry: job.resume.retry }),
            }
          : undefined;
      const request: AgentRequest = {
        prompt: job.prompt,
        history: job.history,
        instructions: job.agent.instructions,
        environment,
        model: runtime.model,
        ...(runtime.thinking && { thinking: runtime.thinking }),
        ...(secret && { credential: secret.name }),
        ...(endpoint && { endpoint }),
        tools: [...platformTools(job.tools ?? [], backend), ...gitTools, ...fileTools],
        builtinSubagents: (job.role ?? "manager") === "worker",
        confinement,
        ...(guardedAdvice && { guardedAdvice }),
        ...(resume && { resume }),
      };
      const outcome = await runAgent(agent, request, {
        reply,
        progress: (update) => tracker.update(update),
        transcript: transcript.file,
        steering,
        signal: stop.signal,
        log,
        saveSecret,
        maskSecret: addCredential,
      }, workdir);
      return { outcome, started: reply.started };
    },
    onFallback: (runtime, error, next) =>
      void reportIssue(
        "runtime_failed",
        `${runtimeLabel(runtime)} failed before replying; falling back to ${runtimeLabel(next)}: ${error}`,
        { runtime: runtime.id, model: runtime.model.id, next: next.id, error }
      ),
    onSecretFallback: (runtime, error, secret, next) => {
      tracker.update({ step: "Trying another model secret" });
      void reportIssue(
        "runtime_failed",
        `${runtimeLabel(runtime)} failed before replying with the model secret "${secret.label}"; trying "${next.label}": ${error}`,
        { runtime: runtime.id, model: runtime.model.id, secret: secret.id, next: next.id, error }
      );
    },
    onAttempt: (runtime, index) =>
      tracker.update({
        status: "running",
        runtime: runtime.name,
        model: runtime.model.name,
        step: index === 0 ? "Starting the agent" : `Falling back to ${runtimeLabel(runtime)}`,
      }),
    signal: stop.signal,
    log,
  });
  reply.finish();
  // The OOM killer acted while the agent worked: whatever it killed (a test
  // server, the agent's own subprocess), the run issue should say so.
  const oomKillsAtEnd = await oomKillCount();
  if (
    oomKillsAtStart !== undefined &&
    oomKillsAtEnd !== undefined &&
    oomKillsAtEnd > oomKillsAtStart
  ) {
    const kills = oomKillsAtEnd - oomKillsAtStart;
    log(`The kernel's OOM killer killed ${kills} process(es) during the run.`);
    await reportIssue(
      "oom_kill",
      `The kernel's OOM killer killed ${kills} process(es) in the sandbox during the run.`,
      { kills, outcome: outcome.status }
    );
  }
  // Commit and push leftovers before the run ends: the next turn's sandbox
  // clones this branch. Meanwhile, save the transcript one last time: the
  // next turn continues it. Both run after a cancel too, unless the backend
  // has already closed the run.
  if (stopReason === "closed") transcript.stop();
  else await Promise.all([transcript.finish(), gitWorkspace?.finalize()]);
  // Nothing is accepted after `run-finished`: a title still on its way gets
  // a few more seconds after a good reply, and none after a failed one.
  if (outcome.status === "completed" && !stopReason) await titling?.settle(TITLE_GRACE_MS);
  titling?.cancel();

  // The server keeps or deletes the working directory by this.
  const workspace = reporter.closed ? undefined : await workspaceState(workdir, (await gitWorkspace?.folders()) ?? []);
  // And the worker's copies of repositories by this.
  const copies = workspace && (await borrowedCopies(workdir));
  if (copies) workspace.copies = copies;
  if (workspace) log(`Working directory: ${workspace.clean ? "clean" : workspace.dirty?.map(({ kind }) => kind).join(", ")}.`);

  // The backend has already closed the run (lease expired, session deleted):
  // there is nobody left to tell.
  if (!reporter.closed) {
    if (outcome.status === "completed") {
      tracker.update({
        status: "completed",
        step: gitWorkspace?.finalStep ?? "Reply delivered",
      });
      emit({ type: "run-finished", status: "completed", workspace });
    } else if (stopReason === "cancel") {
      tracker.update({
        status: "completed",
        step: gitWorkspace?.finalStep ?? "Stopped by user",
      });
      emit({ type: "run-finished", status: "cancelled", workspace });
    } else {
      const error =
        outcome.status === "failed" ? outcome.error : "The agent was stopped.";
      log(`Run failed: ${error}`);
      tracker.update({ status: "failed", step: "Run failed" });
      emit({ type: "run-finished", status: "failed", error, workspace });
    }
    await reporter.drain();
  }

  commands.abort();
  reporter.stop();
  health.stop();
  onBackendOutageEnded(undefined);
  stopModelReporter();
  transcript.stop();
  await rm(transcripts, { recursive: true, force: true }).catch(() => {});
  await gitWorkspace?.close();
  // A configured directory is the operator's: it outlives the run.
  if (scratch) await rm(workdir, { recursive: true, force: true }).catch(() => {});
  log(`Run ${runId} finished (${stopReason ?? outcome.status}).`);
}

/**
 * Where the agent works: the directory in `APEX_AGENT_WORKDIR`, created if
 * missing and left alone afterwards, or a fresh scratch directory that only
 * this run sees and the runner deletes. Relative paths resolve from the
 * runner's own directory.
 */
async function agentWorkdir() {
  const configured = process.env.APEX_AGENT_WORKDIR?.trim();
  if (!configured) {
    return { dir: await mkdtemp(path.join(tmpdir(), "apex-run-")), scratch: true };
  }
  const dir = path.resolve(configured);
  await mkdir(dir, { recursive: true });
  return { dir, scratch: false };
}

/** Run the agent in the run's working directory. An agent that throws fails the run. */
async function runAgent(
  agent: Agent,
  request: AgentRequest,
  context: Omit<AgentContext, "workdir">,
  workdir: string
): Promise<AgentOutcome> {
  try {
    return await agent.run(request, { ...context, workdir });
  } catch (err) {
    return context.signal.aborted
      ? { status: "aborted" }
      : { status: "failed", error: errorMessage(err) };
  }
}

// Exit explicitly: the SDK's subprocess or an open stream must not keep a
// finished runner alive.
// `model-usage <provider>` isn't a run: it has no backend and no token.
const job = process.argv[2] === "model-usage" ? runComputerUsage(process.argv[3]) : main();
job.then(() => process.exit(0), fatalWithReport);
