import "./helpers/env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  describeWorkflowOutput,
  describeWorkflowTrigger,
  findWorkflowVariables,
  formatScheduleInterval,
  MAX_SCHEDULE_INTERVAL_MINUTES,
  MAX_WORKFLOW_OUTPUT_API_KEY_CHARS,
  MAX_WORKFLOW_OUTPUT_BODY_CHARS,
  MAX_WORKFLOW_OUTPUT_TITLE_CHARS,
  MAX_WORKFLOW_VARIABLE_CHARS,
  nextScheduledRunAt,
  parseWorkflowGraph,
  renderWorkflowPrompt,
  sessionEventMatches,
  taskEventMatches,
  workflowNameKey,
  workflowOutputVariable,
  workflowUpstreamIds,
  workflowVariableIssues,
} from "../../protocol/src/workflows.ts";

// The graph validator and prompt variables, without a server:
//
//   npm run test:workflow-graph -w app

const AGENT = "00000000-0000-4000-8000-000000000001";
/** A member of the workspace: who tasks are assigned to. */
const MEMBER = "00000000-0000-4000-8000-000000000003";
const LABEL = "00000000-0000-4000-8000-0000000000aa";
const trigger = { id: "trigger", name: "Manual trigger", config: { kind: "manual" } };
const agent = (id, name, prompt, position) => ({
  id,
  name,
  config: { kind: "agent", agentId: AGENT, prompt },
  ...(position ? { position } : {}),
});

/** trigger → research → draft → review, plus trigger → side (a parallel branch). */
function sample(prompts = {}) {
  return {
    nodes: [
      trigger,
      agent("research", "Research", prompts.research ?? "Find sources."),
      agent("draft", "Draft writer", prompts.draft ?? "Write a draft."),
      agent("review", "Review", prompts.review ?? "Review it."),
      agent("side", "Side quest", prompts.side ?? "Something else."),
    ],
    edges: [
      { from: "trigger", to: "research" },
      { from: "research", to: "draft" },
      { from: "draft", to: "review" },
      { from: "trigger", to: "side" },
    ],
  };
}

test("variables are {{name.field}} tokens; other braces are plain text", () => {
  const found = findWorkflowVariables(
    "Use {{Research.output}} and {{ Draft writer . output }}, not {{nothing}} or {{a.b-c}} or {{.output}}."
  );
  assert.deepEqual(
    found.map(({ nodeName, field, text }) => ({ nodeName, field, text })),
    [
      { nodeName: "Research", field: "output", text: "{{Research.output}}" },
      { nodeName: "Draft writer", field: "output", text: "{{ Draft writer . output }}" },
    ]
  );
  assert.equal(found[0].start, 4);
  assert.equal(found[0].end, 4 + "{{Research.output}}".length);

  // The last dot splits name and field, so names may contain dots.
  assert.deepEqual(
    findWorkflowVariables("{{v1.2 notes.output}}").map((v) => v.nodeName),
    ["v1.2 notes"]
  );
  assert.equal(workflowNameKey("  Draft   Writer "), "draft writer");
  assert.equal(workflowOutputVariable(" Research "), "{{Research.output}}");
});

test("upstream ids are every ancestor, not just the direct parents", () => {
  const graph = sample();
  assert.deepEqual([...workflowUpstreamIds(graph, "review")].sort(), ["draft", "research", "trigger"]);
  assert.deepEqual([...workflowUpstreamIds(graph, "side")], ["trigger"]);
  assert.deepEqual([...workflowUpstreamIds(graph, "trigger")], []);
});

test("a variable must read one agent node that runs before it", () => {
  // Ancestors at any depth are fine, names match ignoring case and spacing.
  const ok = sample({ review: "Check {{draft  WRITER.output}} against {{research.output}}." });
  assert.deepEqual(workflowVariableIssues(ok), []);
  assert.equal(parseWorkflowGraph(ok).ok, true);

  const cases = [
    ["{{Nobody.output}}", /no node is named "Nobody"/],
    ["{{Side quest.output}}", /"Side quest" doesn't run before it/],
    ["{{Review.output}}", /can't read its own output/],
    ["{{Manual trigger.output}}", /is the trigger, which has no output/],
    ["{{Research.ouput}}", /a node only has an output: write \{\{Research\.output\}\}/],
  ];
  for (const [prompt, message] of cases) {
    const graph = sample({ review: `Look at ${prompt}` });
    const issues = workflowVariableIssues(graph);
    assert.equal(issues.length, 1, prompt);
    assert.equal(issues[0].nodeId, "review");
    assert.equal(issues[0].text, prompt);
    assert.match(issues[0].message, message);

    const parsed = parseWorkflowGraph(graph);
    assert.equal(parsed.ok, false, prompt);
    assert.match(parsed.error, /^Node "Review" uses \{\{/);
    assert.match(parsed.error, message);
  }

  // A later node can't be read either: the reader would start before it ran.
  const backwards = sample({ research: "Improve {{Review.output}}" });
  assert.match(workflowVariableIssues(backwards)[0].message, /"Review" doesn't run before it/);

  // A field other than output is only an error when it names a node.
  assert.deepEqual(workflowVariableIssues(sample({ review: "Fill {{ user.email }} in." })), []);
});

test("a name shared by two nodes can't be read until one is renamed", () => {
  const graph = sample({ review: "{{Research.output}}" });
  graph.nodes.push(agent("research2", "research", "Again."));
  graph.edges.push({ from: "trigger", to: "research2" });
  const [issue] = workflowVariableIssues(graph);
  assert.match(issue.message, /more than one node is named "Research"/);
  // Duplicate names are fine as long as no prompt reads them.
  assert.equal(parseWorkflowGraph({ ...graph, nodes: graph.nodes.map((n) =>
    n.id === "review" ? agent("review", "Review", "No variables.") : n
  ) }).ok, true);
});

test("issues are reported for unfinished graphs too", () => {
  const graph = sample({ draft: "{{Review.output}}" });
  graph.nodes[2] = { ...graph.nodes[2], config: { kind: "agent", agentId: "", prompt: "{{Review.output}}" } };
  assert.equal(workflowVariableIssues(graph).length, 1);
});

test("rendering fills in outputs and leaves everything else as written", () => {
  const outputs = new Map([
    ["research", "three sources"],
    ["draft writer", null],
  ]);
  const rendered = renderWorkflowPrompt(
    "A: {{Research.output}} B: {{ draft writer.output }} C: {{Unknown.output}} D: {{x.name}}",
    (key) => (outputs.has(key) ? outputs.get(key) : undefined)
  );
  assert.equal(rendered, "A: three sources B:  C: {{Unknown.output}} D: {{x.name}}");

  // An output can't break the prompt it lands in: it is not re-scanned.
  assert.equal(
    renderWorkflowPrompt("{{a.output}}/{{b.output}}", (key) => (key === "a" ? "{{b.output}}" : "B")),
    "{{b.output}}/B"
  );

  const long = "x".repeat(MAX_WORKFLOW_VARIABLE_CHARS + 10);
  const cut = renderWorkflowPrompt("{{a.output}}", () => long);
  assert.ok(cut.startsWith("x".repeat(MAX_WORKFLOW_VARIABLE_CHARS)));
  assert.match(cut, /output cut at 50,000 characters/);
});

test("positions are optional, validated and rounded", () => {
  const graph = sample();
  graph.nodes[0] = { ...trigger, position: { x: 10.4, y: -20.6 } };
  const parsed = parseWorkflowGraph(graph);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.graph.nodes[0].position, { x: 10, y: -21 });
  assert.equal("position" in parsed.graph.nodes[1], false);

  for (const position of [{ x: "1", y: 2 }, { x: 1 }, { x: Infinity, y: 0 }, { x: 0, y: 1e9 }, [1, 2]]) {
    const bad = sample();
    bad.nodes[1] = agent("research", "Research", "Find sources.", position);
    const result = parseWorkflowGraph(bad);
    assert.equal(result.ok, false, JSON.stringify(position));
    assert.match(result.error, /position/);
  }
});

// The editor's graph model (components/workflows/graph/model.ts).
const model = await import("../components/workflows/graph/model.ts");

test("layout runs left to right and keeps chains straight", () => {
  const chain = model.layoutGraph(["t", "a", "b"], [
    { from: "t", to: "a" },
    { from: "a", to: "b" },
  ]);
  assert.deepEqual([...chain.values()].map(({ y }) => y), [0, 0, 0]);
  assert.ok(chain.get("a").x > chain.get("t").x && chain.get("b").x > chain.get("a").x);

  // Two branches split around the trigger's row and their join sits between them.
  const graph = sample();
  graph.edges.push({ from: "side", to: "review" });
  const layout = model.layoutGraph(
    graph.nodes.map((node) => node.id),
    graph.edges
  );
  const research = layout.get("research");
  const side = layout.get("side");
  assert.equal(research.x, side.x);
  assert.ok(Math.abs(research.y - side.y) >= model.NODE_HEIGHT, "branches don't overlap");
  assert.equal(layout.get("draft").y, research.y, "a chain continues on its row");
  assert.ok(layout.get("review").x > layout.get("draft").x, "a join comes after its longest branch");
});

test("loops are refused and renames carry the variables along", () => {
  const edges = [
    { source: "t", target: "a" },
    { source: "a", target: "b" },
  ];
  assert.equal(model.wouldLoop(edges, "b", "a"), true);
  assert.equal(model.wouldLoop(edges, "a", "a"), true);
  assert.equal(model.wouldLoop(edges, "t", "b"), false);

  const node = (id, name, prompt = "") => ({
    id,
    type: id === "t" ? "trigger" : "agent",
    position: { x: 0, y: 0 },
    data: { name, agentId: "", prompt },
  });
  const nodes = [
    node("t", "Manual trigger"),
    node("a", "Researcher"),
    node("b", "Writer", "Use {{researcher.output}} and {{ Researcher.output }}, not {{Other.output}}."),
  ];
  const renamed = model.renameVariables(
    nodes.map((n) => (n.id === "a" ? { ...n, data: { ...n.data, name: "Scout" } } : n)),
    "a",
    "Researcher",
    "Scout"
  );
  assert.equal(
    renamed.find((n) => n.id === "b").data.prompt,
    "Use {{Scout.output}} and {{Scout.output}}, not {{Other.output}}."
  );
  // Never towards an empty name, and not while another node keeps the old one.
  assert.equal(model.renameVariables(nodes, "a", "Researcher", "  "), nodes);
  const twin = [...nodes, node("c", "Researcher")];
  assert.equal(model.renameVariables(twin, "a", "Researcher", "Scout"), twin);

  assert.equal(model.uniqueName("Agent", [node("x", "agent"), node("y", "Agent 2")]), "Agent 3");
});

// ---------------------------------------------------------------------------
// Triggers
// ---------------------------------------------------------------------------

const triggerGraph = (config) => ({
  nodes: [
    { id: "trigger", name: "Trigger", config },
    agent("one", "First", "Do it."),
  ],
  edges: [{ from: "trigger", to: "one" }],
});

test("schedule triggers validate their interval and normalize the anchor", () => {
  const parsed = parseWorkflowGraph(
    triggerGraph({ kind: "schedule", everyMinutes: 360, startAt: "2026-12-01T09:00:00+01:00" })
  );
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.graph.nodes[0].config, {
    kind: "schedule",
    everyMinutes: 360,
    startAt: "2026-12-01T08:00:00.000Z",
  });

  // No anchor is the common case; it stays absent.
  const plain = parseWorkflowGraph(triggerGraph({ kind: "schedule", everyMinutes: 15 }));
  assert.equal(plain.ok, true);
  assert.deepEqual(plain.graph.nodes[0].config, { kind: "schedule", everyMinutes: 15 });

  for (const everyMinutes of [0, -5, 1.5, "60", MAX_SCHEDULE_INTERVAL_MINUTES + 1]) {
    const bad = parseWorkflowGraph(triggerGraph({ kind: "schedule", everyMinutes }));
    assert.equal(bad.ok, false, String(everyMinutes));
    assert.match(bad.error, /interval of whole minutes/);
  }
  const badStart = parseWorkflowGraph(
    triggerGraph({ kind: "schedule", everyMinutes: 60, startAt: "tomorrow" })
  );
  assert.equal(badStart.ok, false);
  assert.match(badStart.error, /start time/);
});

test("webhook triggers need no fields and still give later nodes an output", () => {
  const graph = triggerGraph({ kind: "webhook" });
  graph.nodes[1].config.prompt = "Handle {{Trigger.output}}.";
  const parsed = parseWorkflowGraph(graph);
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.error);
  assert.deepEqual(parsed.graph.nodes[0].config, { kind: "webhook" });
  assert.deepEqual(workflowVariableIssues(graph), []);

  // The manual trigger still has no output.
  const manual = triggerGraph({ kind: "manual" });
  manual.nodes[1].config.prompt = "Handle {{Trigger.output}}.";
  assert.match(workflowVariableIssues(manual)[0].message, /is the trigger, which has no output/);
});

test("task event triggers normalize their filter and reject bad values", () => {
  const cases = [
    [{ on: "created" }, { kind: "task_event", on: "created" }],
    [{ on: "completed" }, { kind: "task_event", on: "completed" }],
    [{ on: "reopened" }, { kind: "task_event", on: "reopened" }],
    [
      { on: "status_changed", to: "in_review" },
      { kind: "task_event", on: "status_changed", to: "in_review" },
    ],
    [{ on: "status_changed" }, { kind: "task_event", on: "status_changed", to: null }],
    [
      { on: "comment_added", by: "agent" },
      { kind: "task_event", on: "comment_added", by: "agent" },
    ],
    [{ on: "comment_added" }, { kind: "task_event", on: "comment_added", by: "any" }],
    [
      { on: "assigned", toUserId: MEMBER },
      { kind: "task_event", on: "assigned", toUserId: MEMBER },
    ],
    [{ on: "assigned" }, { kind: "task_event", on: "assigned", toUserId: null }],
    // An "any assignee" filter saved when agents owned tasks still means anyone.
    [{ on: "assigned", toAgentId: null }, { kind: "task_event", on: "assigned", toUserId: null }],
    [
      { on: "priority_changed", to: "urgent" },
      { kind: "task_event", on: "priority_changed", to: "urgent" },
    ],
    [{ on: "priority_changed" }, { kind: "task_event", on: "priority_changed", to: null }],
    [
      { on: "label_added", labelId: LABEL },
      { kind: "task_event", on: "label_added", labelId: LABEL },
    ],
    [{ on: "label_added" }, { kind: "task_event", on: "label_added", labelId: null }],
  ];
  for (const [config, expected] of cases) {
    const parsed = parseWorkflowGraph(triggerGraph({ kind: "task_event", ...config }));
    assert.equal(parsed.ok, true, JSON.stringify(config));
    assert.deepEqual(parsed.graph.nodes[0].config, expected);
  }

  for (const config of [
    { on: "nope" },
    { on: "status_changed", to: "shipped" },
    { on: "comment_added", by: "robot" },
    { on: "assigned", toUserId: "someone" },
    // Tasks are assigned to members now (docs/user-ownership.md §4).
    { on: "assigned", toAgentId: MEMBER },
    { on: "priority_changed", to: "asap" },
    { on: "label_added", labelId: "bug" },
  ]) {
    const bad = parseWorkflowGraph(triggerGraph({ kind: "task_event", ...config }));
    assert.equal(bad.ok, false, JSON.stringify(config));
  }
});

test("task event filters match the changes they describe", () => {
  const status = { on: "status_changed", from: "todo", to: "in_review" };
  assert.equal(taskEventMatches({ on: "status_changed", to: null }, status), true);
  assert.equal(taskEventMatches({ on: "status_changed", to: "in_review" }, status), true);
  assert.equal(taskEventMatches({ on: "status_changed", to: "done" }, status), false);
  assert.equal(taskEventMatches({ on: "created" }, status), false);

  const completed = { on: "completed", from: "in_review" };
  assert.equal(taskEventMatches({ on: "completed" }, completed), true);
  assert.equal(taskEventMatches({ on: "status_changed", to: "done" }, completed), false);

  const reopened = { on: "reopened", from: "done", to: "todo" };
  assert.equal(taskEventMatches({ on: "reopened" }, reopened), true);
  assert.equal(taskEventMatches({ on: "completed" }, reopened), false);

  const comment = { on: "comment_added", body: "Looks good", by: "agent" };
  assert.equal(taskEventMatches({ on: "comment_added", by: "any" }, comment), true);
  assert.equal(taskEventMatches({ on: "comment_added", by: "agent" }, comment), true);
  assert.equal(taskEventMatches({ on: "comment_added", by: "user" }, comment), false);

  const assigned = {
    on: "assigned",
    from: null,
    to: { id: MEMBER, name: "Ada" },
  };
  assert.equal(taskEventMatches({ on: "assigned", toUserId: null }, assigned), true);
  assert.equal(taskEventMatches({ on: "assigned", toUserId: MEMBER }, assigned), true);
  assert.equal(
    taskEventMatches({ on: "assigned", toUserId: "00000000-0000-4000-8000-000000000002" }, assigned),
    false
  );
  // An activity entry from when agents owned tasks names an agent: no member filter matches it.
  const legacy = { on: "assigned", from: null, to: { id: MEMBER, name: "Builder", agent: true } };
  assert.equal(taskEventMatches({ on: "assigned", toUserId: MEMBER }, legacy), false);

  const priority = { on: "priority_changed", from: "low", to: "urgent" };
  assert.equal(taskEventMatches({ on: "priority_changed", to: null }, priority), true);
  assert.equal(taskEventMatches({ on: "priority_changed", to: "urgent" }, priority), true);
  assert.equal(taskEventMatches({ on: "priority_changed", to: "low" }, priority), false);

  const labeled = { on: "label_added", label: { id: LABEL, name: "bug", color: "red" } };
  assert.equal(taskEventMatches({ on: "label_added", labelId: null }, labeled), true);
  assert.equal(taskEventMatches({ on: "label_added", labelId: LABEL }, labeled), true);
  assert.equal(
    taskEventMatches({ on: "label_added", labelId: "00000000-0000-4000-8000-000000000009" }, labeled),
    false
  );
  assert.equal(taskEventMatches({ on: "priority_changed", to: null }, labeled), false);
});

test("session event triggers normalize their filter and reject bad values", () => {
  const cases = [
    [{ on: "created" }, { kind: "session_event", on: "created" }],
    [{ on: "prompt_sent" }, { kind: "session_event", on: "prompt_sent" }],
    [{ on: "archived" }, { kind: "session_event", on: "archived" }],
    [{ on: "unarchived" }, { kind: "session_event", on: "unarchived" }],
    [{ on: "deleted" }, { kind: "session_event", on: "deleted" }],
    [
      { on: "run_finished", to: "failed" },
      { kind: "session_event", on: "run_finished", to: "failed" },
    ],
    [{ on: "run_finished" }, { kind: "session_event", on: "run_finished", to: null }],
    [
      { on: "run_finished", to: null },
      { kind: "session_event", on: "run_finished", to: null },
    ],
  ];
  for (const [config, expected] of cases) {
    const parsed = parseWorkflowGraph(triggerGraph({ kind: "session_event", ...config }));
    assert.equal(parsed.ok, true, JSON.stringify(config));
    assert.deepEqual(parsed.graph.nodes[0].config, expected);
  }

  for (const config of [
    {},
    { on: "nope" },
    { on: "renamed" },
    { on: "run_finished", to: "queued" },
    { on: "run_finished", to: "succeeded" },
  ]) {
    const bad = parseWorkflowGraph(triggerGraph({ kind: "session_event", ...config }));
    assert.equal(bad.ok, false, JSON.stringify(config));
  }
});

test("session event filters match the changes they describe", () => {
  const finished = { on: "run_finished", status: "failed", runId: "run-1", error: "boom" };
  assert.equal(sessionEventMatches({ on: "run_finished", to: null }, finished), true);
  assert.equal(sessionEventMatches({ on: "run_finished", to: "failed" }, finished), true);
  assert.equal(sessionEventMatches({ on: "run_finished", to: "completed" }, finished), false);
  assert.equal(sessionEventMatches({ on: "prompt_sent" }, finished), false);

  const prompt = { on: "prompt_sent", text: "Hello", attachments: [] };
  assert.equal(sessionEventMatches({ on: "prompt_sent" }, prompt), true);
  assert.equal(sessionEventMatches({ on: "created" }, prompt), false);

  for (const on of ["created", "archived", "unarchived", "deleted"]) {
    assert.equal(sessionEventMatches({ on }, { on }), true);
    const other = on === "deleted" ? "created" : "deleted";
    assert.equal(sessionEventMatches({ on }, { on: other }), false);
  }
});

test("schedules count from their anchor and describe themselves", () => {
  const now = new Date("2026-12-01T10:03:00Z");
  // No anchor: one interval from now.
  assert.equal(
    nextScheduledRunAt({ everyMinutes: 60 }, now).toISOString(),
    "2026-12-01T11:03:00.000Z"
  );
  // A previous due time keeps the wall clock stable.
  assert.equal(
    nextScheduledRunAt({ everyMinutes: 60 }, now, new Date("2026-12-01T10:00:00Z")).toISOString(),
    "2026-12-01T11:00:00.000Z"
  );
  // A past anchor is aligned: the next 09:00 after now is tomorrow.
  assert.equal(
    nextScheduledRunAt(
      { everyMinutes: 1_440, startAt: "2026-12-01T09:00:00Z" },
      now
    ).toISOString(),
    "2026-12-02T09:00:00.000Z"
  );
  // A future anchor is the first run.
  assert.equal(
    nextScheduledRunAt(
      { everyMinutes: 1_440, startAt: "2026-12-05T09:00:00Z" },
      now
    ).toISOString(),
    "2026-12-05T09:00:00.000Z"
  );
  // Missed intervals aren't replayed: two days behind still means tomorrow.
  assert.equal(
    nextScheduledRunAt(
      { everyMinutes: 1_440, startAt: "2026-11-29T09:00:00Z" },
      now
    ).toISOString(),
    "2026-12-02T09:00:00.000Z"
  );

  assert.equal(formatScheduleInterval(1), "Every minute");
  assert.equal(formatScheduleInterval(15), "Every 15 minutes");
  assert.equal(formatScheduleInterval(60), "Every hour");
  assert.equal(formatScheduleInterval(360), "Every 6 hours");
  assert.equal(formatScheduleInterval(1_440), "Every day");
  assert.equal(formatScheduleInterval(90), "Every 90 minutes");
  assert.equal(formatScheduleInterval(2_880), "Every 2 days");

  assert.equal(describeWorkflowTrigger({ kind: "manual" }), "When someone presses Run");
  assert.equal(describeWorkflowTrigger({ kind: "schedule", everyMinutes: 360 }), "Every 6 hours");
  assert.equal(describeWorkflowTrigger({ kind: "webhook" }), "When the webhook is called");
  assert.equal(
    describeWorkflowTrigger({ kind: "task_event", on: "status_changed", to: "in_review" }),
    "When a task moves to In review"
  );
  assert.equal(
    describeWorkflowTrigger({ kind: "task_event", on: "priority_changed", to: null }),
    "When a task's priority changes"
  );
  assert.equal(
    describeWorkflowTrigger({ kind: "task_event", on: "label_added", labelId: null }),
    "When a task gets a label"
  );
  assert.equal(
    describeWorkflowTrigger({ kind: "session_event", on: "archived" }),
    "When a session is archived"
  );
  assert.equal(
    describeWorkflowTrigger({ kind: "session_event", on: "run_finished", to: "failed" }),
    "When a session's run fails"
  );
  assert.equal(
    describeWorkflowTrigger({ kind: "session_event", on: "run_finished", to: null }),
    "When a session's run finishes"
  );
});

test("the editor round-trips every trigger kind", () => {
  for (const config of [
    { kind: "manual" },
    { kind: "schedule", everyMinutes: 90, startAt: "2026-12-01T09:00:00.000Z" },
    { kind: "webhook" },
    {
      kind: "task_event",
      on: "status_changed",
      to: "in_review",
    },
    { kind: "session_event", on: "archived" },
    {
      kind: "session_event",
      on: "run_finished",
      to: "failed",
    },
  ]) {
    const graph = triggerGraph(config);
    const flow = model.toFlow(graph);
    const back = model.toWorkflowGraph(flow.nodes, flow.edges);
    assert.deepEqual(back.nodes[0].config, config);
    // Positions are laid out on load; a second pass is stable.
    const again = model.toFlow(back);
    assert.equal(
      model.graphKey(model.toWorkflowGraph(again.nodes, again.edges)),
      model.graphKey(back)
    );
  }

  // Switching kinds renames only names that were still a default.
  assert.equal(model.isDefaultTriggerName("Manual trigger"), true);
  assert.equal(model.isDefaultTriggerName("Webhook trigger"), true);
  assert.equal(model.isDefaultTriggerName("Session event trigger"), true);
  assert.equal(model.isDefaultTriggerName("Nightly report"), false);
  assert.equal(model.defaultTriggerName("schedule"), "Schedule trigger");

  // A local datetime-local value converts to an ISO instant and back.
  const local = "2026-12-01T09:00";
  assert.equal(model.toDateTimeLocal(new Date(local).toISOString()), local);
});

test("output nodes validate their delivery and describe themselves", () => {
  const notification = {
    id: "notify",
    name: "Notify the team",
    config: {
      kind: "output",
      type: "notification",
      title: "Nightly report ready",
      body: "See {{Research.output}} for details.",
    },
  };
  const webhook = {
    id: "call",
    name: "Call the deploy hook",
    config: {
      kind: "output",
      type: "webhook",
      url: "https://hooks.example.com/deploy",
      method: "PUT",
      apiKey: "wsk_123",
      body: '{"commit": "{{Research.output}}"}',
    },
  };
  const graph = {
    nodes: [
      trigger,
      agent("research", "Research", "Find sources."),
      notification,
      webhook,
    ],
    edges: [
      { from: "trigger", to: "research" },
      { from: "research", to: "notify" },
      { from: "notify", to: "call" },
    ],
  };
  const parsed = parseWorkflowGraph(graph);
  assert.equal(parsed.ok, true);
  // A webhook normalizes absent fields to its defaults.
  assert.deepEqual(parsed.graph.nodes[3].config, webhook.config);

  // A bare webhook is a POST without a key or body.
  const bare = parseWorkflowGraph({
    nodes: [
      trigger,
      { id: "call", name: "Call", config: { kind: "output", type: "webhook", url: "http://localhost:9/x" } },
    ],
    edges: [{ from: "trigger", to: "call" }],
  });
  assert.equal(bare.ok, true);
  assert.deepEqual(bare.graph.nodes[1].config, {
    kind: "output",
    type: "webhook",
    url: "http://localhost:9/x",
    method: "POST",
    apiKey: "",
    body: "",
  });

  // Notifications trim their title and keep their body as written.
  const trimmed = parseWorkflowGraph({
    nodes: [
      trigger,
      { id: "n", name: "N", config: { kind: "output", type: "notification", title: "  Hello  " } },
    ],
    edges: [{ from: "trigger", to: "n" }],
  });
  assert.equal(trimmed.ok, true);
  assert.deepEqual(trimmed.graph.nodes[1].config, {
    kind: "output",
    type: "notification",
    title: "Hello",
    body: "",
  });

  // Every way a delivery can be unusable.
  const outputGraph = (config) => ({
    nodes: [trigger, { id: "o", name: "Out", config }],
    edges: [{ from: "trigger", to: "o" }],
  });
  for (const config of [
    { kind: "output" },
    { kind: "output", type: "email" },
    { kind: "output", type: "notification" },
    { kind: "output", type: "notification", title: "  " },
    { kind: "output", type: "notification", title: "x".repeat(MAX_WORKFLOW_OUTPUT_TITLE_CHARS + 1) },
    { kind: "output", type: "notification", title: "Hi", body: "x".repeat(MAX_WORKFLOW_OUTPUT_BODY_CHARS + 1) },
    { kind: "output", type: "webhook" },
    { kind: "output", type: "webhook", url: "not a url" },
    { kind: "output", type: "webhook", url: "ftp://example.com/x" },
    { kind: "output", type: "webhook", url: "https://example.com/x", method: "GET" },
    { kind: "output", type: "webhook", url: "https://example.com/x", apiKey: "k".repeat(MAX_WORKFLOW_OUTPUT_API_KEY_CHARS + 1) },
    { kind: "output", type: "webhook", url: "https://example.com/x", body: "x".repeat(MAX_WORKFLOW_OUTPUT_BODY_CHARS + 1) },
  ]) {
    const bad = parseWorkflowGraph(outputGraph(config));
    assert.equal(bad.ok, false, JSON.stringify(config));
  }

  // How the cards and the logs describe a delivery.
  assert.equal(
    describeWorkflowOutput({ kind: "output", type: "notification", title: "Hi", body: "" }),
    "Notifies every member's inbox"
  );
  assert.equal(
    describeWorkflowOutput({
      kind: "output",
      type: "webhook",
      url: "https://hooks.example.com/deploy",
      method: "POST",
      apiKey: "",
      body: "",
    }),
    "POST https://hooks.example.com/deploy"
  );
});

test("output templates read variables under the same rules as prompts", () => {
  const notify = (id, title, body) => ({
    id,
    name: "Notify",
    config: { kind: "output", type: "notification", title, body },
  });

  // A notification may read every node that runs before it, in title or body.
  const ok = {
    nodes: [
      trigger,
      agent("research", "Research", "Find sources."),
      notify("n", "{{Research.output}} is ready", "Details:\n{{research .output}}"),
    ],
    edges: [
      { from: "trigger", to: "research" },
      { from: "research", to: "n" },
    ],
  };
  assert.deepEqual(workflowVariableIssues(ok), []);
  assert.equal(parseWorkflowGraph(ok).ok, true);

  // An unreadable variable is an issue on the template it is written in.
  const bad = {
    nodes: [
      trigger,
      agent("side", "Side quest", "Something else."),
      agent("other", "Other quest", "Not wired to the notification."),
      notify("n", "Report: {{Other quest.output}}", "Bye: {{Nobody.output}}"),
    ],
    edges: [
      { from: "trigger", to: "side" },
      { from: "trigger", to: "other" },
      { from: "side", to: "n" },
    ],
  };
  const issues = workflowVariableIssues(bad);
  assert.equal(issues.length, 2);
  assert.deepEqual(
    issues.map(({ nodeId, template }) => ({ nodeId, template })),
    [
      { nodeId: "n", template: "title" },
      { nodeId: "n", template: "body" },
    ]
  );
  assert.match(issues[0].message, /doesn't run before it/);
  assert.match(issues[1].message, /no node is named/);
  assert.equal(parseWorkflowGraph(bad).ok, false);

  // A webhook's request body reads variables the same way.
  const hook = {
    nodes: [
      trigger,
      agent("research", "Research", "Find sources."),
      {
        id: "h",
        name: "Call",
        config: {
          kind: "output",
          type: "webhook",
          url: "https://hooks.example.com/x",
          method: "POST",
          apiKey: "",
          body: '{"summary": "{{Side quest.output}}"}',
        },
      },
    ],
    edges: [
      { from: "trigger", to: "research" },
      { from: "research", to: "h" },
    ],
  };
  const hookIssues = workflowVariableIssues(hook);
  assert.equal(hookIssues.length, 1);
  assert.equal(hookIssues[0].template, "body");
  assert.equal(parseWorkflowGraph(hook).ok, false);

  // Rendering fills the templates from earlier outputs, cut like prompts.
  const rendered = renderWorkflowPrompt(
    "Report {{research.output}} · {{missing.output}}",
    (key) => (key === "research" ? "R" : undefined)
  );
  assert.equal(rendered, "Report R · {{missing.output}}");
  assert.equal(
    renderWorkflowPrompt("{{research.output}}", () => "x".repeat(MAX_WORKFLOW_VARIABLE_CHARS + 5)),
    "x".repeat(MAX_WORKFLOW_VARIABLE_CHARS) +
      `\n\n[… output cut at ${MAX_WORKFLOW_VARIABLE_CHARS.toLocaleString("en-US")} characters]`
  );
});

test("the editor round-trips output nodes and renames their variables", () => {
  const graph = {
    nodes: [
      trigger,
      agent("research", "Research", "Find sources."),
      {
        id: "n",
        name: "Notification",
        config: {
          kind: "output",
          type: "notification",
          title: "{{Research.output}} ready",
          body: "Read {{research.output}} now.",
        },
      },
      {
        id: "h",
        name: "Webhook call",
        config: {
          kind: "output",
          type: "webhook",
          url: "https://hooks.example.com/deploy",
          method: "PUT",
          apiKey: "wsk_123",
          body: '{"note": "{{Research.output}}"}',
        },
      },
    ],
    edges: [
      { from: "trigger", to: "research" },
      { from: "research", to: "n" },
      { from: "n", to: "h" },
    ],
  };

  const flow = model.toFlow(graph);
  assert.deepEqual(flow.nodes.map((node) => node.type), [
    "trigger",
    "agent",
    model.OUTPUT_NODE_TYPE,
    model.OUTPUT_NODE_TYPE,
  ]);
  const back = model.toWorkflowGraph(flow.nodes, flow.edges);
  assert.deepEqual(back.nodes[2].config, graph.nodes[2].config);
  assert.deepEqual(back.nodes[3].config, graph.nodes[3].config);

  // Output node defaults: a fresh notification, and the default names.
  const fresh = model.emptyOutputData("notification");
  assert.equal(fresh.outputType, "notification");
  assert.equal(fresh.webhookMethod, "POST");
  assert.equal(model.defaultOutputName("webhook"), "Webhook call");
  assert.equal(model.isDefaultOutputName("notification"), true);
  assert.equal(model.isDefaultOutputName("Nightly report"), false);

  // Renaming a node rewrites the variables in its output templates too.
  const renamed = model.renameVariables(flow.nodes, "research", "Research", "Deep research");
  const notify = renamed.find((node) => node.id === "n");
  assert.equal(notify.data.notificationTitle, "{{Deep research.output}} ready");
  assert.equal(notify.data.notificationBody, "Read {{Deep research.output}} now.");
  const hook = renamed.find((node) => node.id === "h");
  assert.equal(hook.data.webhookBody, '{"note": "{{Deep research.output}}"}');

  // The output a delivery records is readable from the nodes after it.
  const upstream = model.reachableIds(flow.nodes, flow.edges);
  assert.equal(upstream.has("h"), true);
});

// ---------------------------------------------------------------------------
// Paths: one value of a JSON output, `{{Node.output.some.path}}`
// ---------------------------------------------------------------------------

const {
  formatWorkflowPath,
  parseWorkflowJson,
  readWorkflowOutputPath,
  workflowOutputPaths,
  workflowSamplePaths,
} = await import("../../protocol/src/workflows.ts");

const webhookTrigger = { id: "trigger", name: "Webhook trigger", config: { kind: "webhook" } };

/** Webhook trigger → Review (an agent whose prompt is `prompt`). */
const webhookGraph = (prompt) => ({
  nodes: [webhookTrigger, agent("review", "Review", prompt)],
  edges: [{ from: "trigger", to: "review" }],
});

/** A webhook payload exactly as `handleWorkflowWebhook` writes it. */
const webhookPayload = (body, headers = { "content-type": "application/json" }) =>
  JSON.stringify({ trigger: "webhook", at: "2026-11-25T17:00:00.000Z", webhook: { body, headers } }, null, 2);

test("a path after .output picks keys and list items; the first .output ends the name", () => {
  const found = findWorkflowVariables(
    'A {{Webhook trigger.output.webhook.body.user.email}} B {{ Parse . output .items[0] ["first name"] }} ' +
      "C {{v1.2 notes.output}} D {{Bad.output.a b}} E {{Agent.output.result.output}} F {{Hook.output.headers.x-github-event}} G {{List.output[-1]}}"
  );
  assert.deepEqual(
    found.map(({ nodeName, field, path, pathText, pathError }) => ({
      nodeName,
      field,
      path,
      pathText,
      bad: !!pathError,
    })),
    [
      { nodeName: "Webhook trigger", field: "output", path: ["webhook", "body", "user", "email"], pathText: ".webhook.body.user.email", bad: false },
      { nodeName: "Parse", field: "output", path: ["items", 0, "first name"], pathText: '.items[0] ["first name"]', bad: false },
      { nodeName: "v1.2 notes", field: "output", path: [], pathText: "", bad: false },
      { nodeName: "Bad", field: "output", path: [], pathText: ".a b", bad: true },
      { nodeName: "Agent", field: "output", path: ["result", "output"], pathText: ".result.output", bad: false },
      { nodeName: "Hook", field: "output", path: ["headers", "x-github-event"], pathText: ".headers.x-github-event", bad: false },
      { nodeName: "List", field: "output", path: [-1], pathText: "[-1]", bad: false },
    ]
  );
  assert.match(found[3].pathError, /its path breaks at "b"/);

  // A name may contain ".output" as long as more text follows it in the word.
  assert.deepEqual(
    findWorkflowVariables("{{Step.outputs check.output.x}}").map((v) => [v.nodeName, v.path]),
    [["Step.outputs check", ["x"]]]
  );

  assert.equal(formatWorkflowPath(["webhook", "body", "items", 0, "first name", 'say "hi"']),
    '.webhook.body.items[0]["first name"]["say \\"hi\\""]');
  assert.equal(workflowOutputVariable("Hook ", ["body", 2]), "{{Hook.output.body[2]}}");
  assert.equal(workflowOutputVariable("Hook", ".body[2]"), "{{Hook.output.body[2]}}");
  // What formatWorkflowPath writes, findWorkflowVariables reads back.
  const path = ["a", "b c", 3, "x-y", 'q"uote'];
  assert.deepEqual(findWorkflowVariables(workflowOutputVariable("N", path))[0].path, path);
});

test("paths read JSON outputs, fenced replies and JSON text inside them", () => {
  const payload = webhookPayload({ user: { email: "ada@example.com" }, items: [{ id: 1 }, { id: 2 }], n: null });
  const read = (output, path) => readWorkflowOutputPath(output, path);
  assert.deepEqual(read(payload, ["webhook", "body", "user", "email"]), { found: true, value: "ada@example.com" });
  assert.deepEqual(read(payload, ["webhook", "body", "items", -1, "id"]), { found: true, value: 2 });
  assert.deepEqual(read(payload, ["webhook", "body", "items", "0", "id"]), { found: true, value: 1 });
  assert.deepEqual(read(payload, ["webhook", "body", "n"]), { found: true, value: null });
  assert.deepEqual(read(payload, ["webhook", "body", "nope"]), { found: false });
  assert.deepEqual(read(payload, ["webhook", "body", "items", 5]), { found: false });
  assert.deepEqual(read(payload, ["webhook", "body", "user", "email", "x"]), { found: false });
  assert.deepEqual(read("plain words", ["x"]), { found: false });

  // An agent that fences its JSON can still be read into.
  const reply = 'Here it is:\n```json\n{"score": 7, "tags": ["a", "b"]}\n```\nAnything else?';
  assert.deepEqual(parseWorkflowJson(reply), { score: 7, tags: ["a", "b"] });
  assert.deepEqual(read(reply, ["tags", 1]), { found: true, value: "b" });

  // A webhook call's answer is JSON text inside the node's JSON result.
  const call = JSON.stringify({ type: "webhook", status: 200, body: '{"id": "abc"}' });
  assert.deepEqual(read(call, ["body", "id"]), { found: true, value: "abc" });

  // A body that arrived as text (not JSON) is a string: paths into it find nothing.
  assert.deepEqual(read(webhookPayload("a=1&b=2"), ["webhook", "body"]), { found: true, value: "a=1&b=2" });
  assert.deepEqual(read(webhookPayload("a=1&b=2"), ["webhook", "body", "a"]), { found: false });
});

test("rendering a path fills in the value: text as is, the rest as JSON, nothing when missing", () => {
  const payload = webhookPayload({ user: { email: "ada@example.com" }, count: 3, ok: true, n: null, items: [{ id: 1 }] });
  const missing = [];
  const rendered = renderWorkflowPrompt(
    "E={{Webhook trigger.output.webhook.body.user.email}} C={{webhook trigger.output.webhook.body.count}} " +
      "O={{Webhook trigger.output.webhook.body.ok}} N={{Webhook trigger.output.webhook.body.n}} " +
      "I={{Webhook trigger.output.webhook.body.items}} M=[{{Webhook trigger.output.webhook.body.nope}}] " +
      "B={{Webhook trigger.output.a b}}",
    (key) => (key === "webhook trigger" ? payload : undefined),
    (variable) => missing.push(variable.text)
  );
  assert.equal(
    rendered,
    'E=ada@example.com C=3 O=true N=null I=[\n  {\n    "id": 1\n  }\n] M=[] B={{Webhook trigger.output.a b}}'
  );
  assert.deepEqual(missing, ["{{Webhook trigger.output.webhook.body.nope}}"]);

  // Without a path the whole output fills in, exactly as before.
  assert.equal(renderWorkflowPrompt("{{Webhook trigger.output}}", () => payload), payload);
});

test("paths into a trigger's payload are checked, and the usual slips get a fix", () => {
  const ok = [
    "{{Webhook trigger.output}}",
    "{{Webhook trigger.output.webhook.body}}",
    "{{Webhook trigger.output.webhook.body.anything[3].deep}}",
    "{{Webhook trigger.output.webhook.headers.x-github-event}}",
    "{{ webhook  TRIGGER . output . at }}",
  ];
  for (const prompt of ok) {
    assert.deepEqual(workflowVariableIssues(webhookGraph(prompt)), [], prompt);
    assert.equal(parseWorkflowGraph(webhookGraph(prompt)).ok, true, prompt);
  }

  const cases = [
    // The body sits under "webhook" in the payload.
    ["{{Webhook trigger.output.body}}", /"Webhook trigger" has no \.body in its output: write \{\{Webhook trigger\.output\.webhook\.body\}\}/],
    ["{{Webhook trigger.output.body.email}}", /write \{\{Webhook trigger\.output\.webhook\.body\.email\}\}/],
    ["{{Webhook trigger.output.headers.x-github-event}}", /write \{\{Webhook trigger\.output\.webhook\.headers\.x-github-event\}\}/],
    // A field other than output on a node reads through its output.
    ["{{Webhook trigger.body}}", /fields are read through its output: write \{\{Webhook trigger\.output\.webhook\.body\}\}/],
    ["{{Webhook trigger.ouput}}", /a node only has an output: write \{\{Webhook trigger\.output\}\}/],
    // A key that is nowhere in the shape lists what is there.
    ["{{Webhook trigger.output.webhook.bdy}}", /has no \.webhook\.bdy in its output; try \.webhook\.body, \.webhook\.headers/],
    ["{{Webhook trigger.output.a b}}", /its path breaks at "b"/],
  ];
  for (const [prompt, message] of cases) {
    const issues = workflowVariableIssues(webhookGraph(`Look at ${prompt}`));
    assert.equal(issues.length, 1, prompt);
    assert.equal(issues[0].text, prompt);
    assert.match(issues[0].message, message, prompt);
    const parsed = parseWorkflowGraph(webhookGraph(`Look at ${prompt}`));
    assert.equal(parsed.ok, false, prompt);
    assert.match(parsed.error, /^Node "Review" uses \{\{/);
  }

  // A task's own fields sit two levels down.
  const taskGraph = {
    nodes: [
      { id: "trigger", name: "Task event trigger", config: { kind: "task_event", on: "created" } },
      agent("review", "Review", "{{Task event trigger.output.title}}"),
    ],
    edges: [{ from: "trigger", to: "review" }],
  };
  assert.match(
    workflowVariableIssues(taskGraph)[0].message,
    /write \{\{Task event trigger\.output\.task\.task\.title\}\}/
  );

  // An agent's reply has no known shape: any path is allowed.
  assert.deepEqual(workflowVariableIssues(sample({ review: "{{Research.output.summary.points[0]}}" })), []);
  // A path doesn't make an unknown node acceptable.
  assert.match(workflowVariableIssues(sample({ review: "{{Nobody.output.x}}" }))[0].message, /no node is named "Nobody"/);
});

test("every path the shapes offer is in the payloads the triggers really send", () => {
  const task = {
    id: "t1", number: 4, title: "Fix it", description: "Now", status: "todo", priority: "high",
    assignee: null, labels: ["bug"], createdAt: "2026-11-25T17:00:00.000Z", completedAt: null,
  };
  const session = {
    id: "s1", title: "Chat", kind: "chat", createdAt: "x", updatedAt: "y", archivedAt: null, owner: null,
  };
  const at = "2026-11-25T17:00:00.000Z";
  const payloads = [
    [{ kind: "schedule", everyMinutes: 60 }, { trigger: "schedule", at, schedule: { everyMinutes: 60, scheduledFor: at } }],
    [{ kind: "webhook" }, JSON.parse(webhookPayload({ a: 1 }))],
    [{ kind: "task_event", on: "created" }, { trigger: "task_event", at, task: { event: { on: "created" }, task, actor: { kind: "user" } } }],
    [{ kind: "session_event", on: "created" }, { trigger: "session_event", at, session: { event: { on: "created" }, session } }],
    [{ kind: "output", type: "notification", title: "T", body: "" }, { type: "notification", title: "T", recipients: 2 }],
    [{ kind: "output", type: "webhook", url: "https://x.example", method: "POST", apiKey: "", body: "" }, { type: "webhook", status: 200, body: "ok" }],
  ];
  for (const [config, payload] of payloads) {
    const paths = workflowOutputPaths(config);
    assert.ok(paths.length > 0, config.kind);
    for (const path of paths) {
      const [variable] = findWorkflowVariables(workflowOutputVariable("N", path));
      assert.equal(readWorkflowOutputPath(JSON.stringify(payload), variable.path).found, true, `${config.kind} ${path}`);
    }
  }
  assert.deepEqual(workflowOutputPaths({ kind: "webhook" }), [".webhook.body", ".webhook.headers", ".trigger", ".at"]);
  assert.equal(workflowOutputPaths({ kind: "task_event", on: "created" })[0], ".task.task.title");
  assert.deepEqual(workflowOutputPaths({ kind: "agent", agentId: AGENT, prompt: "x" }), []);
  assert.deepEqual(workflowOutputPaths({ kind: "manual" }), []);
});

test("a sample output lists its paths, and the editor offers them with the shape's", () => {
  const payload = webhookPayload({ user: { email: "a@b.c", "first name": "Ada" }, items: [{ id: 1 }, { id: 2 }] }, { "x-github-event": "push" });
  assert.deepEqual(workflowSamplePaths(payload), [
    ".trigger",
    ".at",
    ".webhook",
    ".webhook.body",
    ".webhook.body.user",
    ".webhook.body.user.email",
    '.webhook.body.user["first name"]',
    ".webhook.body.items",
    ".webhook.body.items[0]",
    ".webhook.body.items[0].id",
    ".webhook.headers",
    ".webhook.headers.x-github-event",
  ]);
  assert.deepEqual(workflowSamplePaths("just words"), []);

  const flow = model.toFlow(webhookGraph("{{Webhook trigger.output.webhook.body.user.email}}"));
  const hook = flow.nodes.find((n) => n.id === "trigger");
  const paths = model.outputPathsOf(hook, payload);
  assert.deepEqual(paths.slice(0, 4), [".webhook.body", ".webhook.headers", ".trigger", ".at"]);
  assert.ok(paths.includes(".webhook.body.user.email"));
  // A sample from another trigger kind is ignored.
  const scheduled = JSON.stringify({ trigger: "schedule", at: "x", schedule: { everyMinutes: 5, scheduledFor: "x" } });
  assert.deepEqual(model.outputPathsOf(hook, scheduled), [".webhook.body", ".webhook.headers", ".trigger", ".at"]);
  // An agent offers what its last JSON reply had.
  const review = flow.nodes.find((n) => n.id === "review");
  assert.deepEqual(model.outputPathsOf(review, '{"score": 7}'), [".score"]);
  assert.deepEqual(model.outputPathsOf(review, "No JSON here."), []);
});

test("renaming a node keeps the paths its variables read", () => {
  const flow = model.toFlow(
    webhookGraph('Mail {{Webhook trigger.output.webhook.body.user.email}} about {{webhook trigger.output.webhook.body.items[0]["first name"]}}; all: {{Webhook trigger.output}}')
  );
  const renamed = model.renameVariables(flow.nodes, "trigger", "Webhook trigger", "Signup hook");
  assert.equal(
    renamed.find((n) => n.id === "review").data.prompt,
    'Mail {{Signup hook.output.webhook.body.user.email}} about {{Signup hook.output.webhook.body.items[0]["first name"]}}; all: {{Signup hook.output}}'
  );
});
