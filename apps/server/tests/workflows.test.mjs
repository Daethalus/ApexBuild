import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { startFakeWorker } from "./helpers/worker.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";


// Run against the test server (`npm run dev:test`) with a worker of its own and the scripted runtime enabled
// for both. The worker id keeps it apart from your development worker:
//
// Each test workspace is removed in finally; existing workspaces and their
// contents are never edited.
const { baseUrl, workerToken } = await startTestServer();
startFakeWorker({ baseUrl, workerToken });

test("workspace workflows", { timeout: 300_000 }, async (t) => {
  const workspaceIds = [];
  let authCookie;
  let userId;
  /** Other accounts a test signs up, removed at the end. */
  const otherUserIds = [];

  async function api(path, { workspace, method = "GET", body, status = 200 } = {}) {
    const response = await fetch(new URL(workspace ? `/api/workspaces/${workspace}${path}` : `/api${path}`, baseUrl), {
      method,
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = response.status === 204 ? undefined : await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
    return { data, response };
  }

  async function signUpForTests() {
    const response = await fetch(new URL("/api/auth/register", baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: `test-${randomUUID()}@example.com`,
        password: "test-password-123",
        name: "Workflow integration test",
      }),
    });
    const text = await response.text();
    assert.equal(response.status, 201, text);
    const setCookie = response.headers.getSetCookie?.()[0] ?? response.headers.get("set-cookie");
    const cookie = setCookie.split(";")[0];
    const { user } = JSON.parse(text);
    return { cookie, userId: user.id };
  }

  async function createWorkspace(name) {
    const { data } = await api("/workspaces", { method: "POST", body: { name }, status: 201 });
    workspaceIds.push(data.workspace.id);
    return data.workspace;
  }

  async function createAgent(workspaceSlug, name, role) {
    const { data } = await api("/runtimes");
    const runtime = data.runtimes.find((item) => item.id === "scripted");
    assert.ok(runtime, "The scripted runtime must be enabled for these tests");
    const { data: created } = await api("/agents", {
      workspace: workspaceSlug,
      method: "POST",
      body: {
        name,
        role,
        instructions: "Scripted test agent.",
        runtimes: [{ runtime: runtime.id, model: runtime.models[0].id }],
      },
      status: 201,
    });
    return created.agent;
  }

  function scriptMessage(steps) {
    return JSON.stringify(steps);
  }

  const manualNode = { id: "trigger", name: "Manual trigger", config: { kind: "manual" } };

  /** A trigger plus one agent node wired from it. */
  function agentGraph(agent, prompt, { nodeId = "one", name = "First" } = {}) {
    return {
      nodes: [
        manualNode,
        { id: nodeId, name, config: { kind: "agent", agentId: agent.id, prompt } },
      ],
      edges: [{ from: "trigger", to: nodeId }],
    };
  }

  async function createWorkflow(workspaceSlug, body) {
    const { data } = await api("/workflows", {
      workspace: workspaceSlug,
      method: "POST",
      body,
      status: 201,
    });
    return data.workflow;
  }

  async function startRun(workspaceSlug, workflowId) {
    return (await api(`/workflows/${workflowId}/runs`, { workspace: workspaceSlug, method: "POST", status: 201 }))
      .data.run;
  }

  async function runDetail(workspaceSlug, workflowId, runId, query = "") {
    return (await api(`/workflows/${workflowId}/runs/${runId}${query}`, { workspace: workspaceSlug })).data.run;
  }

  async function waitFor(label, fn, timeout = 90_000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const value = await fn();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  ({ cookie: authCookie, userId } = await signUpForTests());

  try {
    const workspaceSlug = (await createWorkspace(`Workflows test ${randomUUID()}`)).slug;
    const manager = await createAgent(workspaceSlug, "Workflow manager", "manager");
    const worker = await createAgent(workspaceSlug, "Workflow worker", "worker");

    await t.test("CRUD validates the graph and the agents it names", async () => {
      const created = await createWorkflow(workspaceSlug, { name: "  First workflow  " });
      assert.equal(created.name, "First workflow");
      assert.equal(created.description, "");
      assert.deepEqual(created.graph, {
        nodes: [{ id: "trigger", name: "Manual trigger", config: { kind: "manual" } }],
        edges: [],
      });
      assert.equal(created.lastRun, null);

      const list = (await api("/workflows", { workspace: workspaceSlug })).data.workflows;
      assert.ok(list.some((workflow) => workflow.id === created.id && workflow.lastRun === null));

      // The protocol validator is the single gate: its message comes back as is.
      const invalid = await api("/workflows", {
        workspace: workspaceSlug,
        method: "POST",
        body: { name: "Invalid", graph: { nodes: [], edges: [] } },
        status: 400,
      });
      assert.equal(invalid.data.error, "The workflow needs at least a trigger node.");

      const missingAgent = await api("/workflows", {
        workspace: workspaceSlug,
        method: "POST",
        body: {
          name: "Missing agent",
          graph: {
            nodes: [
              manualNode,
              {
                id: "ghost",
                name: "Ghost node",
                config: { kind: "agent", agentId: randomUUID(), prompt: "hi" },
              },
            ],
            edges: [{ from: "trigger", to: "ghost" }],
          },
        },
        status: 400,
      });
      assert.match(missingAgent.data.error, /Ghost node/);
      assert.match(missingAgent.data.error, /agent/);

      const renamed = (
        await api(`/workflows/${created.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { name: "Renamed workflow" },
        })
      ).data.workflow;
      assert.equal(renamed.name, "Renamed workflow");

      const rejected = await api(`/workflows/${created.id}`, {
        workspace: workspaceSlug,
        method: "PATCH",
        body: { graph: { nodes: [], edges: [] } },
        status: 400,
      });
      assert.equal(rejected.data.error, "The workflow needs at least a trigger node.");

      // An agent of either role may be picked; both belong to the workspace.
      const withWorker = (
        await api(`/workflows/${created.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { graph: agentGraph(worker, scriptMessage([{ reply: "worker reply" }])) },
        })
      ).data.workflow;
      assert.equal(withWorker.graph.nodes.length, 2);
      assert.equal(withWorker.graph.nodes[1].config.agentId, worker.id);

      await api(`/workflows/${created.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
      await api(`/workflows/${created.id}`, { workspace: workspaceSlug, status: 404 });
    });

    await t.test("a trigger-only workflow completes at once", async () => {
      const workflow = await createWorkflow(workspaceSlug, { name: `Empty ${randomUUID()}` });
      const started = await startRun(workspaceSlug, workflow.id);
      assert.equal(started.status, "completed");
      const detail = await runDetail(workspaceSlug, workflow.id, started.id);
      assert.equal(detail.nodes.length, 1);
      assert.equal(detail.nodes[0].status, "completed");
      assert.ok(detail.logs.some((entry) => entry.message === "Workflow completed"));
      await api(`/workflows/${workflow.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
    });

    await t.test("a single agent node runs through the dispatch queue", async () => {
      const reply = `one ${randomUUID()}`;
      const workflow = await createWorkflow(workspaceSlug, {
        name: `Single node ${randomUUID()}`,
        graph: agentGraph(manager, scriptMessage([{ reply }])),
      });

      const started = await startRun(workspaceSlug, workflow.id);
      assert.equal(started.status, "running");
      assert.equal(started.trigger, "manual");

      const detail = await waitFor("the workflow run to finish", async () => {
        const current = await runDetail(workspaceSlug, workflow.id, started.id);
        return current.run.status === "running" ? null : current;
      });
      assert.equal(detail.run.status, "completed");
      assert.equal(detail.run.error, null);
      assert.ok(detail.run.finishedAt);

      const trigger = detail.nodes.find((node) => node.nodeId === "trigger");
      assert.equal(trigger.status, "completed");
      assert.equal(trigger.kind, "manual");
      const node = detail.nodes.find((node) => node.nodeId === "one");
      assert.equal(node.status, "completed");
      assert.equal(node.kind, "agent");
      assert.equal(node.agentName, manager.name);
      assert.equal(node.output, reply);
      assert.ok(node.runId && node.sessionId);

      // Logs: the run starts, the trigger completes, the node starts and completes.
      const messages = detail.logs.map((entry) => entry.message);
      assert.ok(messages.some((message) => /Workflow started/.test(message)));
      assert.ok(messages.some((message) => /Manual trigger completed/.test(message)));
      assert.ok(messages.some((message) => message.includes("First started · agent")));
      assert.ok(messages.some((message) => message === "First completed"));
      assert.ok(messages.some((message) => message === "Workflow completed"));

      // `?afterLog=` resumes after one id; at the end there is nothing newer.
      const all = await runDetail(workspaceSlug, workflow.id, started.id, "?afterLog=0");
      assert.equal(all.logs.length, detail.logs.length);
      const lastId = detail.logs.at(-1).id;
      const after = await runDetail(workspaceSlug, workflow.id, started.id, `?afterLog=${lastId}`);
      assert.deepEqual(after.logs, []);
      await api(`/workflows/${workflow.id}/runs/${started.id}?afterLog=nope`, {
        workspace: workspaceSlug,
        status: 400,
      });

      // The node's conversation is a real session of kind "workflow", readable
      // by the member who started the run.
      const session = (await api(`/sessions/${node.sessionId}`)).data.session;
      assert.equal(session.kind, "workflow");
      assert.ok(session.messages.some((message) => message.role === "user"));
      assert.ok(
        session.messages.some(
          (message) => message.role === "assistant" && message.versions[0] === reply
        )
      );

      // Its executor goes on with it like with a chat; the node's output stays.
      await api(`/sessions/${node.sessionId}/runs`, {
        method: "POST",
        body: { message: scriptMessage([{ reply: "after the run" }]) },
        status: 202,
      });
      const talked = await waitFor("the reply after the run", async () => {
        const current = (await api(`/sessions/${node.sessionId}`)).data.session;
        return current.messages.at(-1).versions[0] === "after the run" && !current.activeRun ? current : null;
      });
      assert.equal(talked.agentId, manager.id);
      const [{ environment }] = await sql`select assignment ->> 'environment' as environment from runs
        where session_id = ${node.sessionId} and trigger = 'user'`;
      assert.match(environment, /The node has ended/);
      const unchanged = await runDetail(workspaceSlug, workflow.id, started.id);
      assert.deepEqual(unchanged.nodes, detail.nodes);
      assert.deepEqual(unchanged.logs, detail.logs);

      // The list shows the latest run.
      const list = (await api("/workflows", { workspace: workspaceSlug })).data.workflows;
      const listed = list.find((item) => item.id === workflow.id);
      assert.equal(listed.lastRun.id, started.id);
      assert.equal(listed.lastRun.status, "completed");

      const runs = (await api(`/workflows/${workflow.id}/runs`, { workspace: workspaceSlug })).data.runs;
      assert.equal(runs.length, 1);
      assert.equal(runs[0].id, started.id);
    });

    await t.test("a chain starts the next node only after the previous one finished", async () => {
      const firstReply = `first ${randomUUID()}`;
      const secondReply = `second ${randomUUID()}`;
      const workflow = await createWorkflow(workspaceSlug, {
        name: `Chain ${randomUUID()}`,
        graph: {
          nodes: [
            manualNode,
            {
              id: "first",
              name: "First",
              config: { kind: "agent", agentId: manager.id, prompt: scriptMessage([{ reply: firstReply }]) },
            },
            {
              id: "second",
              name: "Second",
              config: { kind: "agent", agentId: worker.id, prompt: scriptMessage([{ reply: secondReply }]) },
            },
          ],
          edges: [
            { from: "trigger", to: "first" },
            { from: "first", to: "second" },
          ],
        },
      });

      const started = await startRun(workspaceSlug, workflow.id);
      const detail = await waitFor("the chained run to finish", async () => {
        const current = await runDetail(workspaceSlug, workflow.id, started.id);
        return current.run.status === "running" ? null : current;
      }, 120_000);
      assert.equal(detail.run.status, "completed");

      const first = detail.nodes.find((node) => node.nodeId === "first");
      const second = detail.nodes.find((node) => node.nodeId === "second");
      assert.equal(first.status, "completed");
      assert.equal(first.output, firstReply);
      assert.equal(second.status, "completed");
      assert.equal(second.output, secondReply);
      assert.ok(
        Date.parse(second.startedAt) >= Date.parse(first.finishedAt),
        "the second node starts only after the first finished"
      );
      const firstCompleted = detail.logs.findIndex((entry) => entry.message === "First completed");
      const secondStarted = detail.logs.findIndex((entry) =>
        entry.message.startsWith("Second started")
      );
      assert.ok(firstCompleted >= 0 && secondStarted > firstCompleted);
    });

    await t.test("a prompt reads an earlier node's output through a variable", async () => {
      const token = `alpha-${randomUUID()}`;
      const graph = {
        nodes: [
          { ...manualNode, position: { x: 0, y: 0 } },
          {
            id: "first",
            name: "Research step",
            config: { kind: "agent", agentId: manager.id, prompt: scriptMessage([{ reply: token }]) },
            position: { x: 376, y: 0 },
          },
          {
            id: "second",
            name: "Second",
            // The scripted runtime replies with whatever the rendered script says.
            config: {
              kind: "agent",
              agentId: worker.id,
              prompt: scriptMessage([{ reply: "got {{ research STEP.output }}" }]),
            },
            position: { x: 752, y: 0 },
          },
        ],
        edges: [
          { from: "trigger", to: "first" },
          { from: "first", to: "second" },
        ],
      };
      const workflow = await createWorkflow(workspaceSlug, { name: `Variables ${randomUUID()}`, graph });
      // Positions round-trip with the graph.
      assert.deepEqual(workflow.graph.nodes.map((node) => node.position), [
        { x: 0, y: 0 },
        { x: 376, y: 0 },
        { x: 752, y: 0 },
      ]);

      // A variable must name a node that runs before the reader.
      const backwards = await api(`/workflows/${workflow.id}`, {
        workspace: workspaceSlug,
        method: "PATCH",
        body: {
          graph: {
            ...graph,
            nodes: graph.nodes.map((node) =>
              node.id === "first"
                ? { ...node, config: { ...node.config, prompt: "Use {{Second.output}}" } }
                : node
            ),
          },
        },
        status: 400,
      });
      assert.equal(
        backwards.data.error,
        'Node "Research step" uses {{Second.output}}, but "Second" doesn\'t run before it: connect it upstream first.'
      );

      const started = await startRun(workspaceSlug, workflow.id);
      const detail = await waitFor("the variable run to finish", async () => {
        const current = await runDetail(workspaceSlug, workflow.id, started.id);
        return current.run.status === "running" ? null : current;
      }, 120_000);
      assert.equal(detail.run.status, "completed");
      assert.deepEqual(detail.graph, workflow.graph);

      const first = detail.nodes.find((node) => node.nodeId === "first");
      const second = detail.nodes.find((node) => node.nodeId === "second");
      assert.equal(first.output, token);
      assert.equal(first.input, scriptMessage([{ reply: token }]));
      assert.equal(second.input, scriptMessage([{ reply: `got ${token}` }]));
      assert.equal(second.output, `got ${token}`);
      assert.ok(
        detail.logs.some((entry) => entry.message.startsWith("Second started · agent") &&
          entry.message.endsWith("· reads Research step"))
      );

      // The agent's conversation shows the prompt with the output filled in.
      const session = (await api(`/sessions/${second.sessionId}`)).data.session;
      const user = session.messages.find((message) => message.role === "user");
      assert.equal(user.versions[0], scriptMessage([{ reply: `got ${token}` }]));
    });

    await t.test("cancel closes the run and its nodes, then stops the agent run", async () => {
      const workflow = await createWorkflow(workspaceSlug, {
        name: `Cancel ${randomUUID()}`,
        graph: agentGraph(manager, scriptMessage([{ sleep: 10_000 }, { reply: "too late" }]), {
          name: "Slow node",
        }),
      });

      const started = await startRun(workspaceSlug, workflow.id);
      const running = await waitFor("the agent node to start", async () => {
        const current = await runDetail(workspaceSlug, workflow.id, started.id);
        const node = current.nodes.find((item) => item.nodeId === "one");
        return node?.status === "running" ? current : null;
      }, 60_000);
      const runningNode = running.nodes.find((node) => node.nodeId === "one");
      assert.ok(runningNode.runId);

      const cancelled = (
        await api(`/workflows/${workflow.id}/runs/${started.id}/cancel`, {
          workspace: workspaceSlug,
          method: "POST",
        })
      ).data.run;
      assert.equal(cancelled.status, "cancelled");
      assert.ok(cancelled.finishedAt);

      const detail = await runDetail(workspaceSlug, workflow.id, started.id);
      assert.equal(detail.run.status, "cancelled");
      assert.equal(detail.nodes.find((node) => node.nodeId === "trigger").status, "completed");
      assert.equal(detail.nodes.find((node) => node.nodeId === "one").status, "cancelled");
      assert.ok(detail.logs.some((entry) => entry.message === "Run cancelled"));

      // The run behind the node is stopped too (its runner may take a moment).
      await waitFor("the agent run to stop", async () => {
        const [row] = await sql`select status from runs where id = ${runningNode.runId}`;
        return row && row.status !== "queued" && row.status !== "running" ? row : null;
      }, 30_000);

      // Cancelling again is idempotent: the run is returned as it now is.
      const again = (
        await api(`/workflows/${workflow.id}/runs/${started.id}/cancel`, {
          workspace: workspaceSlug,
          method: "POST",
        })
      ).data.run;
      assert.equal(again.status, "cancelled");

      // A terminal run can be deleted with its workflow, cascades included.
      await api(`/workflows/${workflow.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
    });

    /** A script that starts one subagent, which plays `script`. */
    const delegate = (script, input = {}) => [
      {
        tool: "spawn_subagents",
        input: { subagents: [{ agent: worker.name, title: "Helper", prompt: scriptMessage(script), ...input }] },
      },
      { reply: "Started a subagent." },
    ];

    /** The run once the node's first turn is over and its subagent works. */
    const waitingForSubagent = (workflow, started) =>
      waitFor("the node to wait for its subagent", async () => {
        const detail = await runDetail(workspaceSlug, workflow.id, started.id);
        const { sessionId } = detail.nodes.find((node) => node.nodeId === "one");
        if (!sessionId) return null;
        const session = (await api(`/sessions/${sessionId}`)).data.session;
        return session.waitingForSubagents && session.subagents[0].status === "running"
          ? { detail, session }
          : null;
      });

    const ended = (workflow, started) =>
      waitFor("the run to end", async () => {
        const detail = await runDetail(workspaceSlug, workflow.id, started.id);
        return detail.run.status === "running" ? null : detail;
      });

    await t.test("a node has a chat's tools, and ends once its subagents reported", async () => {
      const workflow = await createWorkflow(workspaceSlug, {
        name: `Delegates ${randomUUID()}`,
        graph: {
          nodes: [
            manualNode,
            // A node may run a worker agent, which then manages subagents too.
            {
              id: "one",
              name: "First",
              config: {
                kind: "agent",
                agentId: worker.id,
                prompt: scriptMessage(delegate([{ sleep: 2_000 }, { reply: "helped" }])),
              },
            },
            {
              id: "two",
              name: "Second",
              config: { kind: "agent", agentId: manager.id, prompt: "Read {{First.output}}" },
            },
          ],
          edges: [
            { from: "trigger", to: "one" },
            { from: "one", to: "two" },
          ],
        },
      });
      const started = await startRun(workspaceSlug, workflow.id);

      const waiting = await waitingForSubagent(workflow, started);
      assert.equal(waiting.session.lastRun.status, "completed", "the node's first turn is over");
      const statusOf = (detail, id) => detail.nodes.find((node) => node.nodeId === id).status;
      assert.equal(statusOf(waiting.detail, "one"), "running");
      assert.equal(statusOf(waiting.detail, "two"), "pending");

      const detail = await ended(workflow, started);
      assert.equal(detail.run.status, "completed");
      const session = (await api(`/sessions/${waiting.session.id}`)).data.session;
      assert.deepEqual(session.runs.map((run) => run.trigger), ["workflow", "wake"]);
      assert.equal(session.subagents[0].status, "completed");
      assert.ok(session.messages.some((message) => message.kind === "subagent-report"));
      assert.equal(session.agentId, worker.id, "the node's own agent goes on with it");

      // The output is the reply to the reports, not the one before them.
      const output = session.messages.at(-1).versions[0];
      assert.notEqual(output, "Started a subagent.");
      assert.equal(detail.nodes.find((node) => node.nodeId === "one").output, output);
      assert.equal(detail.nodes.find((node) => node.nodeId === "two").input, `Read ${output}`);
      assert.equal(detail.logs.filter((entry) => entry.message === "First completed").length, 1);

      // Every turn of it has what a chat's has.
      const chat = (await api("/sessions", { method: "POST", body: { workspace: workspaceSlug }, status: 201 })).data
        .session;
      await api(`/sessions/${chat.id}/runs`, {
        method: "POST",
        body: { message: scriptMessage([{ reply: "hi" }]) },
        status: 202,
      });
      const assignments = (id) => sql`select assignment from runs where session_id = ${id} order by created_at`;
      const [inChat] = await assignments(chat.id);
      const turns = await assignments(session.id);
      assert.equal(turns.length, 2);
      for (const { assignment } of turns) {
        assert.deepEqual(assignment.tools, inChat.assignment.tools);
        assert.equal(assignment.role, "manager");
        assert.match(assignment.environment, /You run as the node "First" of the ApexBuild workflow "Delegates/);
      }

      await api(`/workflows/${workflow.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
    });

    await t.test("cancelling a run, or stopping a node's session, stops its subagents", async () => {
      const stops = {
        "the run": (workflow, started) =>
          api(`/workflows/${workflow.id}/runs/${started.id}/cancel`, { workspace: workspaceSlug, method: "POST" }),
        "the session": (_workflow, _started, session) =>
          api(`/sessions/${session.id}/stop`, { method: "POST", status: 202 }),
      };
      for (const [what, stop] of Object.entries(stops)) {
        const workflow = await createWorkflow(workspaceSlug, {
          name: `Stop ${randomUUID()}`,
          graph: agentGraph(manager, scriptMessage(delegate([{ sleep: 30_000 }, { reply: "too late" }]))),
        });
        const started = await startRun(workspaceSlug, workflow.id);
        const { session } = await waitingForSubagent(workflow, started);
        await stop(workflow, started, session);

        const detail = await ended(workflow, started);
        const node = detail.nodes.find((item) => item.nodeId === "one");
        assert.equal(node.status, "cancelled", what);
        assert.equal(node.output, null, "the reply before the reports is no output");
        await waitFor(`the subagent to stop with ${what}`, async () => {
          const current = (await api(`/sessions/${session.id}`)).data.session;
          return current.subagents[0].status === "cancelled";
        }, 30_000);
        // A few ticks of the sweeper: nothing wakes it any more.
        await new Promise((resolve) => setTimeout(resolve, 2_500));
        const after = (await api(`/sessions/${session.id}`)).data.session;
        assert.deepEqual(after.runs.map((run) => run.trigger), ["workflow"], what);
        await api(`/workflows/${workflow.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
      }
    });

    await t.test("a node that can't be woken any more fails instead of waiting", async () => {
      const workflow = await createWorkflow(workspaceSlug, {
        name: `Paused ${randomUUID()}`,
        graph: agentGraph(manager, scriptMessage(delegate([{ sleep: 2_000 }, { reply: "helped" }]))),
      });
      const started = await startRun(workspaceSlug, workflow.id);
      const { session } = await waitingForSubagent(workflow, started);
      await sql`update sessions set auto_wakes = 10 where id = ${session.id}`;
      const detail = await ended(workflow, started);
      assert.equal(detail.run.status, "failed");
      assert.match(detail.run.error, /First: Paused after 10 automatic continuations/);
      await api(`/workflows/${workflow.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
    });

    await t.test("a node's agents can't start their own workflow again", async () => {
      const { task } = (
        await api("/tasks", {
          workspace: workspaceSlug,
          method: "POST",
          body: { title: `Loop ${randomUUID()}`, status: "todo" },
          status: 201,
        })
      ).data;
      const move = (status) => ({ tool: "update_task", input: { task: task.id, status } });
      const workflow = await createWorkflow(workspaceSlug, {
        name: `Loop ${randomUUID()}`,
        graph: {
          nodes: [
            { id: "trigger", name: "Task trigger", config: { kind: "task_event", on: "status_changed", to: "in_review" } },
            {
              id: "one",
              name: "First",
              config: {
                kind: "agent",
                agentId: manager.id,
                prompt: scriptMessage([
                  move("todo"),
                  move("in_review"),
                  move("todo"),
                  ...delegate([move("in_review"), { reply: "moved" }], { task: task.id }),
                ]),
              },
            },
          ],
          edges: [{ from: "trigger", to: "one" }],
        },
      });
      await api(`/tasks/${task.id}`, { method: "PATCH", body: { status: "in_review" } });
      const [started] = await waitFor("the first run", async () => {
        const { runs } = (await api(`/workflows/${workflow.id}/runs`, { workspace: workspaceSlug })).data;
        return runs.length ? runs : null;
      });
      assert.equal((await ended(workflow, started)).run.status, "completed");
      const moved = (await api(`/tasks/${task.id}`)).data;
      const reviews = moved.activity.filter((entry) => entry.kind === "status" && entry.to === "in_review");
      assert.equal(reviews.length, 3, "a person, the node's agent and its subagent each moved it");
      const { runs } = (await api(`/workflows/${workflow.id}/runs`, { workspace: workspaceSlug })).data;
      assert.equal(runs.length, 1);
      await api(`/workflows/${workflow.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
    });

    await t.test("a failed node skips its successors and fails the run", async () => {
      const workflow = await createWorkflow(workspaceSlug, {
        name: `Failure ${randomUUID()}`,
        graph: {
          nodes: [
            manualNode,
            {
              id: "first",
              name: "First",
              config: {
                kind: "agent",
                agentId: manager.id,
                prompt: scriptMessage([{ error: "scripted boom" }]),
              },
            },
            {
              id: "second",
              name: "Second",
              config: { kind: "agent", agentId: worker.id, prompt: scriptMessage([{ reply: "never" }]) },
            },
          ],
          edges: [
            { from: "trigger", to: "first" },
            { from: "first", to: "second" },
          ],
        },
      });

      const started = await startRun(workspaceSlug, workflow.id);
      const detail = await waitFor("the failing run to finish", async () => {
        const current = await runDetail(workspaceSlug, workflow.id, started.id);
        return current.run.status === "running" ? null : current;
      });
      assert.equal(detail.run.status, "failed");
      assert.match(detail.run.error, /First/);
      assert.match(detail.run.error, /scripted boom/);
      const first = detail.nodes.find((node) => node.nodeId === "first");
      assert.equal(first.status, "failed");
      assert.match(first.error, /scripted boom/);
      const second = detail.nodes.find((node) => node.nodeId === "second");
      assert.equal(second.status, "cancelled");
      assert.equal(second.runId, null);
      assert.ok(
        detail.logs.some((entry) => entry.message === "Second skipped after First failed")
      );
    });

    await t.test("the sweeper closes a node whose agent run disappeared", async () => {
      const workflow = await createWorkflow(workspaceSlug, {
        name: `Sweep ${randomUUID()}`,
        graph: agentGraph(manager, scriptMessage([{ sleep: 10_000 }, { reply: "never" }]), {
          name: "Orphan node",
        }),
      });
      const started = await startRun(workspaceSlug, workflow.id);
      const running = await waitFor("the agent node to start", async () => {
        const current = await runDetail(workspaceSlug, workflow.id, started.id);
        return current.nodes.find((node) => node.nodeId === "one")?.status === "running"
          ? current
          : null;
      }, 60_000);
      const node = running.nodes.find((item) => item.nodeId === "one");
      assert.ok(node.runId);

      // Simulate a lost run row: the sweeper must reconcile the node and the run.
      await sql`delete from runs where id = ${node.runId}`;
      const detail = await waitFor("the sweeper to reconcile the run", async () => {
        const current = await runDetail(workspaceSlug, workflow.id, started.id);
        return current.run.status === "running" ? null : current;
      }, 20_000);
      assert.equal(detail.run.status, "failed");
      assert.equal(detail.nodes.find((item) => item.nodeId === "one").status, "failed");
      assert.match(detail.run.error, /disappeared/);

      await api(`/workflows/${workflow.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
    });

    await t.test("deleting a workflow cancels its active runs", async () => {
      const workflow = await createWorkflow(workspaceSlug, {
        name: `Delete ${randomUUID()}`,
        graph: agentGraph(manager, scriptMessage([{ sleep: 10_000 }, { reply: "never" }])),
      });
      const started = await startRun(workspaceSlug, workflow.id);
      const running = await waitFor("the agent node to start", async () => {
        const current = await runDetail(workspaceSlug, workflow.id, started.id);
        return current.nodes.find((node) => node.nodeId === "one")?.status === "running"
          ? current
          : null;
      }, 60_000);
      const runId = running.nodes.find((node) => node.nodeId === "one").runId;
      assert.ok(runId);

      await api(`/workflows/${workflow.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
      await api(`/workflows/${workflow.id}`, { workspace: workspaceSlug, status: 404 });
      await api(`/workflows/${workflow.id}/runs/${started.id}`, { workspace: workspaceSlug, status: 404 });
      await waitFor("the agent run to stop", async () => {
        const [row] = await sql`select status from runs where id = ${runId}`;
        return row && row.status !== "queued" && row.status !== "running" ? row : null;
      }, 30_000);
    });

    await t.test("starting a run refuses an agent that went away", async () => {
      const temp = await createAgent(workspaceSlug, `Temp ${randomUUID()}`, "worker");
      const workflow = await createWorkflow(workspaceSlug, {
        name: `Stale agent ${randomUUID()}`,
        graph: agentGraph(temp, scriptMessage([{ reply: "never" }])),
      });
      await api(`/agents/${temp.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });

      const refused = await api(`/workflows/${workflow.id}/runs`, {
        workspace: workspaceSlug,
        method: "POST",
        status: 409,
      });
      assert.match(refused.data.error, /First/);
      assert.match(refused.data.error, /no longer exists|can't run/i);

      await api(`/workflows/${workflow.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
    });

    await t.test("a workflow runs as its executor, and an admin can take it over", async () => {
      // The creator is the executor.
      const workflow = await createWorkflow(workspaceSlug, {
        name: `Executor ${randomUUID()}`,
        graph: agentGraph(manager, scriptMessage([{ reply: "As the creator." }])),
      });
      assert.equal(workflow.executor.id, userId);

      // A second admin, with agents of their own.
      const ownCookie = authCookie;
      const other = await signUpForTests();
      otherUserIds.push(other.userId);
      const [workspaceRow] = await sql`select id from workspaces where slug = ${workspaceSlug}`;
      await sql`
        insert into workspace_members (workspace_id, user_id, role)
        values (${workspaceRow.id}, ${other.userId}, 'admin')`;
      authCookie = other.cookie;
      try {
        const theirManager = await createAgent(workspaceSlug, "Workflow manager", "manager");
        const theirGraph = agentGraph(theirManager, scriptMessage([{ reply: "As the new executor." }]));

        // Agent nodes name the executor's agents, and nobody makes a workflow
        // run as someone else.
        await api(`/workflows/${workflow.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { graph: theirGraph },
          status: 400,
        });
        await api(`/workflows/${workflow.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { executorId: userId },
          status: 403,
        });
        // Taking it over with the old executor's agents is refused too.
        await api(`/workflows/${workflow.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { executorId: other.userId },
          status: 400,
        });

        const { data: taken } = await api(`/workflows/${workflow.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { executorId: other.userId, graph: theirGraph },
        });
        assert.equal(taken.workflow.executor.id, other.userId);
        assert.equal(taken.workflow.executor.name, "Workflow integration test");

        const started = await startRun(workspaceSlug, workflow.id);
        const detail = await waitFor("the workflow run to finish", async () => {
          const current = await runDetail(workspaceSlug, workflow.id, started.id);
          return current.run.status === "running" ? null : current;
        });
        assert.equal(detail.run.status, "completed");
        const node = detail.nodes.find((entry) => entry.nodeId === "one");
        assert.equal(node.output, "As the new executor.");
        const [session] = await sql`select user_id, agent_id from sessions where id = ${node.sessionId}`;
        assert.equal(session.user_id, other.userId, "the node ran as the executor");
        assert.equal(session.agent_id, theirManager.id);
        authCookie = ownCookie;
        // Every member reads a workflow's node transcripts, whoever ran them.
        const { data: read } = await api(`/sessions/${node.sessionId}`);
        assert.equal(read.session.id, node.sessionId);
      } finally {
        authCookie = ownCookie;
        // Later tests count the workspace's members (a notification's inboxes).
        await sql`delete from workspace_members where user_id = ${other.userId}`;
      }
    });

    await t.test("an admin can hand a workflow to another member, who must accept it", async () => {
      const ownerCookie = authCookie;
      const target = await signUpForTests();
      otherUserIds.push(target.userId);
      const [workspaceRow] = await sql`select id from workspaces where slug = ${workspaceSlug}`;
      await sql`
        insert into workspace_members (workspace_id, user_id, role)
        values (${workspaceRow.id}, ${target.userId}, 'member')`;
      try {
        const workflow = await createWorkflow(workspaceSlug, {
          name: `Handover ${randomUUID()}`,
          graph: agentGraph(manager, scriptMessage([{ reply: "Before the handover." }])),
        });
        assert.equal(workflow.executor.id, userId);
        assert.equal(workflow.handover, null);

        // The target must be a workspace member, and not the current executor
        // or the admin asking (use taking over for yourself).
        await api(`/workflows/${workflow.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { handoverTo: randomUUID() },
          status: 400,
        });
        await api(`/workflows/${workflow.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { handoverTo: userId },
          status: 400,
        });
        await api(`/workflows/${workflow.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { handoverTo: target.userId, executorId: userId },
          status: 400,
        });

        // Handing it over does not change who runs it yet.
        const { data: handed } = await api(`/workflows/${workflow.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { handoverTo: target.userId },
        });
        assert.equal(handed.workflow.handover.to.id, target.userId);
        assert.equal(handed.workflow.executor.id, userId);

        authCookie = target.cookie;
        const fromTarget = await api(`/workflows/${workflow.id}`, { workspace: workspaceSlug });
        assert.equal(fromTarget.data.workflow.handover.to.id, target.userId);
        // Until accepting, the target can't edit the workflow like an admin.
        await api(`/workflows/${workflow.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { name: "Mine now" },
          status: 403,
        });
        await api(`/workflows/${workflow.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { handoverTo: target.userId },
          status: 403,
        });

        const theirManager = await createAgent(workspaceSlug, "Workflow manager", "manager");
        const theirGraph = agentGraph(theirManager, scriptMessage([{ reply: "As the new executor." }]));
        // Accepting with the old executor's agent isn't valid: the graph has
        // to name the new executor's agents.
        await api(`/workflows/${workflow.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { executorId: target.userId },
          status: 400,
        });
        const { data: accepted } = await api(`/workflows/${workflow.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { executorId: target.userId, graph: theirGraph },
        });
        assert.equal(accepted.workflow.executor.id, target.userId);
        assert.equal(accepted.workflow.handover, null);

        // The accepted workflow runs as the member who took it over.
        const started = await startRun(workspaceSlug, workflow.id);
        const detail = await waitFor("the handed-over run to finish", async () => {
          const current = await runDetail(workspaceSlug, workflow.id, started.id);
          return current.run.status === "running" ? null : current;
        });
        assert.equal(detail.run.status, "completed");
        const node = detail.nodes.find((entry) => entry.nodeId === "one");
        assert.equal(node.output, "As the new executor.");
        const [session] = await sql`select user_id, agent_id from sessions where id = ${node.sessionId}`;
        assert.equal(session.user_id, target.userId);
        assert.equal(session.agent_id, theirManager.id);

        // A decline clears the request and leaves the executor alone; a
        // pending request can also be cancelled by an admin.
        authCookie = ownerCookie;
        const second = await createWorkflow(workspaceSlug, {
          name: `Declined handover ${randomUUID()}`,
          graph: agentGraph(manager, scriptMessage([{ reply: "never" }])),
        });
        await api(`/workflows/${second.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { handoverTo: target.userId },
        });
        authCookie = target.cookie;
        const { data: declined } = await api(`/workflows/${second.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { handoverTo: null },
        });
        assert.equal(declined.workflow.handover, null);
        assert.equal(declined.workflow.executor.id, userId);
        await api(`/workflows/${second.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { executorId: target.userId, graph: theirGraph },
          status: 403,
        });
        authCookie = ownerCookie;
        await api(`/workflows/${second.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { handoverTo: target.userId },
        });
        const { data: cancelled } = await api(`/workflows/${second.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { handoverTo: null },
        });
        assert.equal(cancelled.workflow.handover, null);
        await api(`/workflows/${second.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
        await api(`/workflows/${workflow.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
      } finally {
        authCookie = ownerCookie;
        await sql`delete from workspace_members where user_id = ${target.userId}`;
      }
    });

    await t.test("the trigger summary is part of every workflow", async () => {
      const manual = await createWorkflow(workspaceSlug, { name: `Triggers ${randomUUID()}` });
      assert.deepEqual(manual.trigger, {
        kind: "manual",
        description: "When someone presses Run",
        nextRunAt: null,
        webhook: {
          configured: false,
          hint: null,
          createdAt: null,
          path: `/api/hooks/workflows/${manual.id}`,
        },
      });

      const scheduled = await createWorkflow(workspaceSlug, {
        name: `Scheduled ${randomUUID()}`,
        graph: {
          nodes: [{ id: "trigger", name: "Schedule trigger", config: { kind: "schedule", everyMinutes: 360 } }],
          edges: [],
        },
      });
      assert.equal(scheduled.trigger.kind, "schedule");
      assert.equal(scheduled.trigger.description, "Every 6 hours");
      assert.ok(scheduled.trigger.nextRunAt);
      const next = Date.parse(scheduled.trigger.nextRunAt);
      assert.ok(next > Date.now() && next <= Date.now() + 6 * 60 * 60 * 1000);

      const list = (await api("/workflows", { workspace: workspaceSlug })).data.workflows;
      assert.equal(list.find((item) => item.id === scheduled.id).trigger.kind, "schedule");

      // Saving the same graph again (the editor sends it on every save) keeps
      // the pending run instead of pushing it an interval out.
      const resaved = (
        await api(`/workflows/${scheduled.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { graph: scheduled.graph },
        })
      ).data.workflow;
      assert.equal(resaved.trigger.nextRunAt, scheduled.trigger.nextRunAt);

      // So does changing what happens when a run is still going.
      const skipping = (
        await api(`/workflows/${scheduled.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: {
            graph: {
              nodes: [
                {
                  id: "trigger",
                  name: "Schedule trigger",
                  config: { kind: "schedule", everyMinutes: 360, overlap: "skip" },
                },
              ],
              edges: [],
            },
          },
        })
      ).data.workflow;
      assert.equal(skipping.graph.nodes[0].config.overlap, "skip");
      assert.equal(skipping.trigger.nextRunAt, scheduled.trigger.nextRunAt);

      // Changing the trigger to manual clears the schedule.
      const backToManual = (
        await api(`/workflows/${scheduled.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { graph: { nodes: [manualNode], edges: [] } },
        })
      ).data.workflow;
      assert.equal(backToManual.trigger.kind, "manual");
      assert.equal(backToManual.trigger.nextRunAt, null);

      for (const id of [manual.id, scheduled.id]) {
        await api(`/workflows/${id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
      }
    });

    await t.test("turning a workflow off stops automatic starts but not Run", async () => {
      // A task-event workflow fires nothing while it is off.
      const taskWorkflow = await createWorkflow(workspaceSlug, {
        name: `Paused task ${randomUUID()}`,
        graph: {
          nodes: [
            {
              id: "trigger",
              name: "Task trigger",
              config: { kind: "task_event", on: "status_changed", to: "in_review" },
            },
          ],
          edges: [],
        },
      });
      assert.equal(taskWorkflow.active, true);

      const paused = (
        await api(`/workflows/${taskWorkflow.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { active: false },
        })
      ).data.workflow;
      assert.equal(paused.active, false);
      const list = (await api("/workflows", { workspace: workspaceSlug })).data.workflows;
      assert.equal(list.find((item) => item.id === taskWorkflow.id).active, false);

      const task = (
        await api("/tasks", {
          workspace: workspaceSlug,
          method: "POST",
          body: { title: `Paused task ${randomUUID()}`, status: "todo" },
          status: 201,
        })
      ).data.task;
      await api(`/tasks/${task.id}`, {
        method: "PATCH",
        body: { status: "in_review" },
      });
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      assert.deepEqual(
        (await api(`/workflows/${taskWorkflow.id}/runs`, { workspace: workspaceSlug })).data.runs,
        []
      );

      // Run is a manual start: it works while the workflow is off.
      assert.equal((await startRun(workspaceSlug, taskWorkflow.id)).trigger, "manual");

      // Turning it back on lets the next matching task event through.
      await api(`/workflows/${taskWorkflow.id}`, {
        workspace: workspaceSlug,
        method: "PATCH",
        body: { active: true },
      });
      await api(`/tasks/${task.id}`, {
        method: "PATCH",
        body: { status: "in_progress" },
      });
      await api(`/tasks/${task.id}`, {
        method: "PATCH",
        body: { status: "in_review" },
      });
      const resumed = await waitFor("the resumed task-triggered run", async () => {
        const found = (await api(`/workflows/${taskWorkflow.id}/runs`, { workspace: workspaceSlug })).data.runs;
        return found.length >= 2 ? found : null;
      }, 30_000);
      assert.ok(resumed.some((run) => run.trigger === "task_event"));

      // A paused schedule has no due instant; resuming counts from then.
      const scheduled = await createWorkflow(workspaceSlug, {
        name: `Paused schedule ${randomUUID()}`,
        graph: {
          nodes: [{ id: "trigger", name: "Schedule trigger", config: { kind: "schedule", everyMinutes: 60 } }],
          edges: [],
        },
      });
      assert.ok(scheduled.trigger.nextRunAt);
      const scheduleOff = (
        await api(`/workflows/${scheduled.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { active: false },
        })
      ).data.workflow;
      assert.equal(scheduleOff.active, false);
      assert.equal(scheduleOff.trigger.nextRunAt, null);
      // Saving the graph while paused doesn't schedule the next run either.
      const resavedPaused = (
        await api(`/workflows/${scheduled.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { graph: scheduled.graph },
        })
      ).data.workflow;
      assert.equal(resavedPaused.active, false);
      assert.equal(resavedPaused.trigger.nextRunAt, null);
      const scheduleOn = (
        await api(`/workflows/${scheduled.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { active: true },
        })
      ).data.workflow;
      assert.equal(scheduleOn.active, true);
      assert.ok(scheduleOn.trigger.nextRunAt);

      // A paused webhook still authenticates, then refuses with 409.
      const webhook = await createWorkflow(workspaceSlug, {
        name: `Paused webhook ${randomUUID()}`,
        graph: {
          nodes: [{ id: "trigger", name: "Webhook trigger", config: { kind: "webhook" } }],
          edges: [],
        },
      });
      const link = (
        await api(`/workflows/${webhook.id}/webhook`, { workspace: workspaceSlug, method: "POST" })
      ).data.webhook;
      const call = () =>
        fetch(new URL(`${link.path}/${link.secret}`, baseUrl), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ paused: true }),
        });
      await api(`/workflows/${webhook.id}`, {
        workspace: workspaceSlug,
        method: "PATCH",
        body: { active: false },
      });
      const refused = await call();
      assert.equal(refused.status, 409);
      await api(`/workflows/${webhook.id}`, {
        workspace: workspaceSlug,
        method: "PATCH",
        body: { active: true },
      });
      const accepted = await call();
      assert.equal(accepted.status, 202);

      // Only a boolean is accepted.
      await api(`/workflows/${webhook.id}`, {
        workspace: workspaceSlug,
        method: "PATCH",
        body: { active: "yes" },
        status: 400,
      });

      for (const id of [taskWorkflow.id, scheduled.id, webhook.id]) {
        await api(`/workflows/${id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
      }
    });

    await t.test("a webhook link starts a run and its secret is shown once", async () => {
      const workflow = await createWorkflow(workspaceSlug, {
        name: `Webhook ${randomUUID()}`,
        graph: {
          nodes: [{ id: "trigger", name: "Webhook trigger", config: { kind: "webhook" } }],
          edges: [],
        },
      });

      // No secret yet: the endpoint can't be called.
      assert.equal(workflow.trigger.webhook.configured, false);
      const noSecret = await fetch(new URL(`${workflow.trigger.webhook.path}/${randomUUID()}`, baseUrl), {
        method: "POST",
      });
      assert.equal(noSecret.status, 404);

      // A non-webhook workflow refuses to issue a secret.
      const manual = await createWorkflow(workspaceSlug, { name: `Manual ${randomUUID()}` });
      const refused = await api(`/workflows/${manual.id}/webhook`, {
        workspace: workspaceSlug,
        method: "POST",
        status: 409,
      });
      assert.match(refused.data.error, /Webhook/);

      // Create the link: the secret is in the response and nowhere else.
      const created = (
        await api(`/workflows/${workflow.id}/webhook`, { workspace: workspaceSlug, method: "POST" })
      ).data.webhook;
      assert.match(created.secret, /^wfh_/);
      assert.equal(created.hint, created.secret.slice(0, created.hint.length));
      assert.equal(created.path, workflow.trigger.webhook.path);
      assert.ok(created.createdAt);

      const detail = (await api(`/workflows/${workflow.id}`, { workspace: workspaceSlug })).data.workflow;
      assert.equal(detail.trigger.webhook.configured, true);
      assert.equal(detail.trigger.webhook.hint, created.hint);
      assert.equal(detail.trigger.webhook.createdAt, created.createdAt);
      // The secret itself is never readable again.
      assert.equal(JSON.stringify(detail).includes(created.secret), false);

      // Saving the graph again (as the editor does) keeps the link alive.
      const resaved = (
        await api(`/workflows/${workflow.id}`, {
          workspace: workspaceSlug,
          method: "PATCH",
          body: { graph: workflow.graph },
        })
      ).data.workflow;
      assert.equal(resaved.trigger.webhook.configured, true);
      assert.equal(resaved.trigger.webhook.hint, created.hint);

      const call = (body, secret = created.secret) =>
        fetch(new URL(`${created.path}/${secret}`, baseUrl), {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Test-Header": "kept" },
          body: JSON.stringify(body),
        });

      const accepted = await call({ hello: "world" });
      assert.equal(accepted.status, 202);
      const { run } = await accepted.json();
      assert.equal(run.trigger, "webhook");
      assert.equal(run.status, "completed");

      const runDetail = (await api(`/workflows/${workflow.id}/runs/${run.id}`, { workspace: workspaceSlug }))
        .data.run;
      assert.equal(runDetail.run.trigger, "webhook");
      const triggerNode = runDetail.nodes.find((node) => node.nodeId === "trigger");
      assert.equal(triggerNode.kind, "webhook");
      assert.equal(triggerNode.status, "completed");
      const payload = JSON.parse(triggerNode.output);
      assert.equal(payload.trigger, "webhook");
      assert.deepEqual(payload.webhook.body, { hello: "world" });
      assert.equal(payload.webhook.headers["x-test-header"], "kept");

      // The same link with the wrong secret is refused.
      const wrong = await call({ hello: "world" }, `${created.secret}x`);
      assert.equal(wrong.status, 401);

      // The header variant keeps the secret out of the URL.
      const withHeader = await fetch(new URL(created.path, baseUrl), {
        method: "POST",
        headers: { Authorization: `Bearer ${created.secret}`, "Content-Type": "application/json" },
        body: JSON.stringify({ via: "header" }),
      });
      assert.equal(withHeader.status, 202);

      // Rotating replaces the secret: the old link dies, the new one works.
      const rotated = (
        await api(`/workflows/${workflow.id}/webhook`, { workspace: workspaceSlug, method: "POST" })
      ).data.webhook;
      assert.notEqual(rotated.secret, created.secret);
      assert.equal((await call({ hello: "old" })).status, 401);
      assert.equal((await call({ hello: "new" }, rotated.secret)).status, 202);

      // Revoking turns the endpoint off.
      await api(`/workflows/${workflow.id}/webhook`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
      assert.equal((await call({ hello: "gone" }, rotated.secret)).status, 404);
      const revoked = (await api(`/workflows/${workflow.id}`, { workspace: workspaceSlug })).data.workflow;
      assert.equal(revoked.trigger.webhook.configured, false);

      await api(`/workflows/${workflow.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
      await api(`/workflows/${manual.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
    });

    await t.test("a prompt reads single fields of a webhook's JSON body with a path", async () => {
      const node = (prompt) => ({
        id: "reader",
        name: "Reader",
        // The scripted runtime replies with whatever the rendered script says.
        config: { kind: "agent", agentId: manager.id, prompt: scriptMessage([{ reply: prompt }]) },
      });
      const graph = (prompt) => ({
        nodes: [{ id: "trigger", name: "Webhook trigger", config: { kind: "webhook" } }, node(prompt)],
        edges: [{ from: "trigger", to: "reader" }],
      });

      // The body sits under "webhook" in the payload; the slip gets a fix.
      const slip = await api("/workflows", {
        workspace: workspaceSlug,
        method: "POST",
        body: { name: `Body slip ${randomUUID()}`, graph: graph("{{Webhook trigger.output.body.user.email}}") },
        status: 400,
      });
      assert.equal(
        slip.data.error,
        'Node "Reader" uses {{Webhook trigger.output.body.user.email}}, but "Webhook trigger" has no .body in its output: write {{Webhook trigger.output.webhook.body.user.email}}.'
      );

      const workflow = await createWorkflow(workspaceSlug, {
        name: `Webhook paths ${randomUUID()}`,
        graph: graph(
          "mail {{Webhook trigger.output.webhook.body.user.email}} last={{Webhook trigger.output.webhook.body.items[-1].id}} " +
            "event={{Webhook trigger.output.webhook.headers.x-event}} gone=[{{Webhook trigger.output.webhook.body.nope}}]"
        ),
      });
      const created = (
        await api(`/workflows/${workflow.id}/webhook`, { workspace: workspaceSlug, method: "POST" })
      ).data.webhook;
      const accepted = await fetch(new URL(`${created.path}/${created.secret}`, baseUrl), {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Event": "signup" },
        body: JSON.stringify({ user: { email: "ada@example.com" }, items: [{ id: 1 }, { id: 2 }] }),
      });
      assert.equal(accepted.status, 202);
      const { run } = await accepted.json();

      const detail = await waitFor("the webhook path run to finish", async () => {
        const current = await runDetail(workspaceSlug, workflow.id, run.id);
        return current.run.status === "running" ? null : current;
      }, 120_000);
      assert.equal(detail.run.status, "completed");
      const reader = detail.nodes.find((item) => item.nodeId === "reader");
      assert.equal(reader.output, "mail ada@example.com last=2 event=signup gone=[]");
      // The start line names what it read and the path that found nothing.
      const started = detail.logs.find((entry) => entry.message.startsWith("Reader started"));
      assert.match(started.message, / · reads Webhook trigger · nothing at \{\{Webhook trigger\.output\.webhook\.body\.nope\}\}$/);

      await api(`/workflows/${workflow.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
    });

    await t.test("a task status change starts the task-event workflow", async () => {
      const workflow = await createWorkflow(workspaceSlug, {
        name: `Task trigger ${randomUUID()}`,
        graph: {
          nodes: [
            {
              id: "trigger",
              name: "Task trigger",
              config: { kind: "task_event", on: "status_changed", to: "in_review" },
            },
            {
              id: "one",
              name: "Reviewer",
              config: { kind: "agent", agentId: manager.id, prompt: scriptMessage([{ reply: "reviewed" }]) },
            },
          ],
          edges: [{ from: "trigger", to: "one" }],
        },
      });

      const task = (
        await api("/tasks", {
          workspace: workspaceSlug,
          method: "POST",
          body: { title: `Trigger me ${randomUUID()}`, status: "todo" },
          status: 201,
        })
      ).data.task;

      // Other changes don't fire it.
      await api(`/tasks/${task.id}`, {
        method: "PATCH",
        body: { status: "in_progress" },
      });
      assert.deepEqual(
        (await api(`/workflows/${workflow.id}/runs`, { workspace: workspaceSlug })).data.runs,
        []
      );

      // Moving it to in_review does.
      await api(`/tasks/${task.id}`, {
        method: "PATCH",
        body: { status: "in_review" },
      });
      const runs = await waitFor("the task-triggered run", async () => {
        const found = (await api(`/workflows/${workflow.id}/runs`, { workspace: workspaceSlug })).data.runs;
        return found.length ? found : null;
      }, 30_000);
      assert.equal(runs.length, 1);
      assert.equal(runs[0].trigger, "task_event");

      const detail = await waitFor("the task-triggered run to finish", async () => {
        const current = await runDetail(workspaceSlug, workflow.id, runs[0].id);
        return current.run.status === "running" ? null : current;
      }, 60_000);
      assert.equal(detail.run.status, "completed");
      const triggerNode = detail.nodes.find((node) => node.nodeId === "trigger");
      const payload = JSON.parse(triggerNode.output);
      assert.equal(payload.trigger, "task_event");
      assert.equal(payload.task.event.on, "status_changed");
      assert.equal(payload.task.event.from, "in_progress");
      assert.equal(payload.task.event.to, "in_review");
      assert.equal(payload.task.task.number, task.number);
      assert.equal(payload.task.task.title, task.title);
      assert.deepEqual(payload.task.actor, { kind: "user" });

      // The automatic run's agent session has no member owner, but any member
      // of the workspace can read it from the run screen.
      const reviewer = detail.nodes.find((node) => node.nodeId === "one");
      assert.ok(reviewer.sessionId);
      const session = (await api(`/sessions/${reviewer.sessionId}`)).data
        .session;
      assert.equal(session.kind, "workflow");
      assert.ok(session.messages.some((message) => message.role === "assistant"));

      // A comment trigger fires on a new comment.
      const commentWorkflow = await createWorkflow(workspaceSlug, {
        name: `Comment trigger ${randomUUID()}`,
        graph: {
          nodes: [
            {
              id: "trigger",
              name: "Comment trigger",
              config: { kind: "task_event", on: "comment_added", by: "user" },
            },
          ],
          edges: [],
        },
      });
      await api(`/tasks/${task.id}/comments`, {
        method: "POST",
        body: { body: "Please take a look." },
        status: 201,
      });
      const commentRuns = await waitFor("the comment-triggered run", async () => {
        const found = (await api(`/workflows/${commentWorkflow.id}/runs`, { workspace: workspaceSlug })).data.runs;
        return found.length ? found : null;
      }, 30_000);
      assert.equal(commentRuns[0].trigger, "task_event");
      const commentDetail = await runDetail(workspaceSlug, commentWorkflow.id, commentRuns[0].id);
      const commentPayload = JSON.parse(
        commentDetail.nodes.find((node) => node.nodeId === "trigger").output
      );
      assert.equal(commentPayload.task.event.on, "comment_added");
      assert.equal(commentPayload.task.event.body, "Please take a look.");
      assert.equal(commentPayload.task.event.by, "user");

      await api(`/workflows/${workflow.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
      await api(`/workflows/${commentWorkflow.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
    });

    await t.test("a session change starts the session-event workflow", async () => {
      const workflow = await createWorkflow(workspaceSlug, {
        name: `Session trigger ${randomUUID()}`,
        graph: {
          nodes: [
            {
              id: "trigger",
              name: "Session trigger",
              config: { kind: "session_event", on: "archived" },
            },
            {
              id: "one",
              name: "Noter",
              config: { kind: "agent", agentId: manager.id, prompt: scriptMessage([{ reply: "noted" }]) },
            },
          ],
          edges: [{ from: "trigger", to: "one" }],
        },
      });

      const session = (
        await api("/sessions", { method: "POST", body: { workspace: workspaceSlug }, status: 201 })
      ).data.session;

      // Creating the session fires nothing: the trigger watches for archives.
      assert.deepEqual(
        (await api(`/workflows/${workflow.id}/runs`, { workspace: workspaceSlug })).data.runs,
        []
      );

      // Archiving it does.
      await api(`/sessions/${session.id}`, { method: "PATCH", body: { archived: true }, status: 204 });
      const runs = await waitFor("the archive-triggered run", async () => {
        const found = (await api(`/workflows/${workflow.id}/runs`, { workspace: workspaceSlug })).data.runs;
        return found.length ? found : null;
      }, 30_000);
      assert.equal(runs.length, 1);
      assert.equal(runs[0].trigger, "session_event");

      const detail = await waitFor("the archive-triggered run to finish", async () => {
        const current = await runDetail(workspaceSlug, workflow.id, runs[0].id);
        return current.run.status === "running" ? null : current;
      }, 60_000);
      assert.equal(detail.run.status, "completed");
      const payload = JSON.parse(detail.nodes.find((node) => node.nodeId === "trigger").output);
      assert.equal(payload.trigger, "session_event");
      assert.equal(payload.session.event.on, "archived");
      assert.equal(payload.session.session.id, session.id);
      assert.equal(payload.session.session.title, session.title);
      assert.equal(payload.session.session.owner.id, userId);

      // A prompt in a chat fires the prompt trigger, and carries the text.
      const promptWorkflow = await createWorkflow(workspaceSlug, {
        name: `Prompt trigger ${randomUUID()}`,
        graph: {
          nodes: [
            {
              id: "trigger",
              name: "Prompt trigger",
              config: { kind: "session_event", on: "prompt_sent" },
            },
          ],
          edges: [],
        },
      });
      const chat = (
        await api("/sessions", {
          method: "POST",
          body: { workspace: workspaceSlug, title: `Prompt me ${randomUUID()}` },
          status: 201,
        })
      ).data.session;
      const message = scriptMessage([{ reply: "chat reply" }]);
      await api(`/sessions/${chat.id}/runs`, {
        method: "POST",
        body: { message, agentId: manager.id },
        status: 202,
      });
      const promptRuns = await waitFor("the prompt-triggered run", async () => {
        const found = (await api(`/workflows/${promptWorkflow.id}/runs`, { workspace: workspaceSlug })).data.runs;
        return found.length ? found : null;
      }, 30_000);
      const promptDetail = await runDetail(workspaceSlug, promptWorkflow.id, promptRuns[0].id);
      const promptPayload = JSON.parse(
        promptDetail.nodes.find((node) => node.nodeId === "trigger").output
      );
      assert.equal(promptPayload.session.event.on, "prompt_sent");
      assert.equal(promptPayload.session.event.text, message);
      assert.deepEqual(promptPayload.session.event.attachments, []);
      assert.equal(promptPayload.session.session.id, chat.id);
      assert.equal(promptPayload.session.session.title, chat.title);

      // Deleting the chat fires the delete trigger, with a goodbye payload.
      const deleteWorkflow = await createWorkflow(workspaceSlug, {
        name: `Delete trigger ${randomUUID()}`,
        graph: {
          nodes: [
            {
              id: "trigger",
              name: "Delete trigger",
              config: { kind: "session_event", on: "deleted" },
            },
          ],
          edges: [],
        },
      });
      await api(`/sessions/${chat.id}`, { method: "DELETE", status: 204 });
      const deleteRuns = await waitFor("the delete-triggered run", async () => {
        const found = (await api(`/workflows/${deleteWorkflow.id}/runs`, { workspace: workspaceSlug })).data.runs;
        return found.length ? found : null;
      }, 30_000);
      const deleteDetail = await runDetail(workspaceSlug, deleteWorkflow.id, deleteRuns[0].id);
      const deletePayload = JSON.parse(
        deleteDetail.nodes.find((node) => node.nodeId === "trigger").output
      );
      assert.equal(deletePayload.session.event.on, "deleted");
      assert.equal(deletePayload.session.session.id, chat.id);
      assert.equal(deletePayload.session.session.title, chat.title);

      await api(`/workflows/${workflow.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
      await api(`/workflows/${promptWorkflow.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
      await api(`/workflows/${deleteWorkflow.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
    });

    await t.test("an automatic start that can't run leaves a failed run", async () => {
      const temp = await createAgent(workspaceSlug, `Auto temp ${randomUUID()}`, "worker");
      const workflow = await createWorkflow(workspaceSlug, {
        name: `Stale auto ${randomUUID()}`,
        graph: {
          nodes: [
            { id: "trigger", name: "Task trigger", config: { kind: "task_event", on: "created" } },
            {
              id: "one",
              name: "Gone",
              config: { kind: "agent", agentId: temp.id, prompt: scriptMessage([{ reply: "never" }]) },
            },
          ],
          edges: [{ from: "trigger", to: "one" }],
        },
      });
      await api(`/agents/${temp.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });

      // The task change still succeeds; the trigger's failure is a run.
      await api("/tasks", {
        workspace: workspaceSlug,
        method: "POST",
        body: { title: `Orphan trigger ${randomUUID()}` },
        status: 201,
      });
      const runs = await waitFor("the failed automatic run", async () => {
        const found = (await api(`/workflows/${workflow.id}/runs`, { workspace: workspaceSlug })).data.runs;
        return found.length ? found : null;
      }, 30_000);
      assert.equal(runs[0].status, "failed");
      assert.equal(runs[0].trigger, "task_event");
      assert.match(runs[0].error, /Gone/);
      assert.match(runs[0].error, /no longer exists|can't run/i);

      await api(`/workflows/${workflow.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
    });

    await t.test("a schedule starts a run when it comes due", async () => {
      const startAt = new Date(Date.now() - 30_000).toISOString();
      const workflow = await createWorkflow(workspaceSlug, {
        name: `Schedule ${randomUUID()}`,
        graph: {
          nodes: [
            {
              id: "trigger",
              name: "Schedule trigger",
              config: { kind: "schedule", everyMinutes: 1, startAt },
            },
          ],
          edges: [],
        },
      });
      assert.equal(workflow.trigger.kind, "schedule");
      assert.ok(workflow.trigger.nextRunAt);

      const runs = await waitFor("the scheduled run", async () => {
        const found = (await api(`/workflows/${workflow.id}/runs`, { workspace: workspaceSlug })).data.runs;
        return found.length ? found : null;
      }, 120_000);
      assert.equal(runs[0].trigger, "schedule");
      const detail = await runDetail(workspaceSlug, workflow.id, runs[0].id);
      assert.equal(detail.run.status, "completed");
      const payload = JSON.parse(detail.nodes.find((node) => node.nodeId === "trigger").output);
      assert.equal(payload.trigger, "schedule");
      assert.equal(payload.schedule.everyMinutes, 1);
      assert.ok(payload.schedule.scheduledFor);

      // The next run is a minute after the one that just fired.
      const next = (await api(`/workflows/${workflow.id}`, { workspace: workspaceSlug })).data.workflow.trigger
        .nextRunAt;
      assert.ok(Date.parse(next) > Date.parse(payload.schedule.scheduledFor));

      await api(`/workflows/${workflow.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
    });

    /** An hourly workflow with a run that is still going, made due a second ago. */
    async function dueWhileRunning(overlap, sleep) {
      const graph = agentGraph(manager, scriptMessage([{ sleep }, { reply: "done" }]));
      graph.nodes[0] = {
        id: "trigger",
        name: "Schedule trigger",
        config: { kind: "schedule", everyMinutes: 60, ...(overlap ? { overlap } : {}) },
      };
      const workflow = await createWorkflow(workspaceSlug, { name: `Overlap ${randomUUID()}`, graph });
      const blocker = await startRun(workspaceSlug, workflow.id);
      assert.equal(blocker.status, "running");
      await makeDue(workflow.id);
      return { id: workflow.id, blocker };
    }
    const makeDue = (id) => sql`update workflows set next_run_at = ${Date.now() - 1_000} where id = ${id}`;
    const runsOf = async (id) => (await api(`/workflows/${id}/runs`, { workspace: workspaceSlug })).data.runs;
    const nextRunOf = async (id) =>
      Date.parse((await api(`/workflows/${id}`, { workspace: workspaceSlug })).data.workflow.trigger.nextRunAt);
    /** Long enough for the sweeper, which looks every second. */
    const sweeps = () => new Promise((resolve) => setTimeout(resolve, 2_500));
    const removeWorkflow = (id) =>
      api(`/workflows/${id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });

    await t.test("a schedule queues a run behind one that is still going", async () => {
      // `undefined`: what a schedule saved before there was a choice does.
      for (const overlap of ["queue", undefined]) {
        const { id, blocker } = await dueWhileRunning(overlap, 6_000);
        await sweeps();
        assert.deepEqual((await runsOf(id)).map((run) => run.id), [blocker.id]);
        assert.ok((await nextRunOf(id)) < Date.now(), "the run stays due");

        const [queued, first] = await waitFor("the queued run", async () => {
          const runs = await runsOf(id);
          return runs.length > 1 ? runs : null;
        });
        assert.equal(queued.trigger, "schedule");
        assert.equal(first.status, "completed");
        assert.ok(Date.parse(queued.startedAt) >= Date.parse(first.finishedAt));
        assert.ok((await nextRunOf(id)) > Date.now());
        await removeWorkflow(id);
      }
    });

    await t.test("a schedule skips a run while one is still going", async () => {
      const { id, blocker } = await dueWhileRunning("skip", 60_000);
      const skipped = () => waitFor("the skip", async () => (await nextRunOf(id)) > Date.now());
      const notes = async () =>
        (await runDetail(workspaceSlug, id, blocker.id)).logs.filter((entry) => /Scheduled run skipped/.test(entry.message));
      await skipped();
      assert.equal((await notes()).length, 1);

      // The run goes on past the next instant: skipped too, and not said again.
      await sql`update workflow_runs set created_at = ${Date.now() - 3 * 60 * 60_000} where id = ${blocker.id}`;
      await makeDue(id);
      await skipped();
      assert.equal((await notes()).length, 1);

      // Nothing was queued: the end of the run starts none.
      await api(`/workflows/${id}/runs/${blocker.id}/cancel`, { workspace: workspaceSlug, method: "POST" });
      await sweeps();
      assert.deepEqual((await runsOf(id)).map((run) => run.id), [blocker.id]);

      // The next instant does.
      await makeDue(id);
      const [next] = await waitFor("the next scheduled run", async () => {
        const runs = await runsOf(id);
        return runs.length > 1 ? runs : null;
      });
      assert.equal(next.trigger, "schedule");
      await removeWorkflow(id);
    });

    await t.test("a schedule starts a run next to one that is still going", async () => {
      const { id, blocker } = await dueWhileRunning("allow", 60_000);
      const [parallel] = await waitFor("the parallel run", async () => {
        const runs = await runsOf(id);
        return runs.length > 1 ? runs : null;
      });
      assert.equal(parallel.trigger, "schedule");
      assert.equal(parallel.status, "running");
      assert.equal((await runDetail(workspaceSlug, id, blocker.id)).run.status, "running");
      assert.ok((await nextRunOf(id)) > Date.now());
      await removeWorkflow(id);
    });

    await t.test("a notification output node writes to every member's inbox", async () => {
      const reply = `summary ${randomUUID()}`;
      // A webhook output below also calls this workflow's own hook link.
      const workflow = await createWorkflow(workspaceSlug, {
        name: `Notifier ${randomUUID()}`,
        graph: {
          nodes: [
            manualNode,
            {
              id: "research",
              name: "Research",
              config: { kind: "agent", agentId: manager.id, prompt: scriptMessage([{ reply }]) },
            },
            {
              id: "notify",
              name: "Notification",
              config: {
                kind: "output",
                type: "notification",
                title: "Nightly report: {{Research.output}}",
                body: "The full reply:\n{{research.output}}",
              },
            },
          ],
          edges: [
            { from: "trigger", to: "research" },
            { from: "research", to: "notify" },
          ],
        },
      });

      const started = await startRun(workspaceSlug, workflow.id);
      const detail = await waitFor("the notifying run to finish", async () => {
        const current = await runDetail(workspaceSlug, workflow.id, started.id);
        return current.run.status === "running" ? null : current;
      });
      assert.equal(detail.run.status, "completed");

      const node = detail.nodes.find((n) => n.nodeId === "notify");
      assert.equal(node.kind, "output");
      assert.equal(node.status, "completed");
      assert.equal(node.sessionId, null);
      // The delivery is what the node was given, variables filled in.
      assert.equal(node.input, `Nightly report: ${reply}\n\nThe full reply:\n${reply}`);
      // The result names the delivery and is readable downstream.
      const result = JSON.parse(node.output);
      assert.equal(result.type, "notification");
      assert.equal(result.title, `Nightly report: ${reply}`);
      assert.equal(result.recipients, 1);
      assert.ok(
        detail.logs.some((entry) => entry.message === "Notification completed · notified 1 member")
      );

      // The inbox of the member who ran it has the item, unread.
      const inbox = (await api(`/inbox?workspace=${workspaceSlug}`)).data;
      const item = inbox.items.find((entry) => entry.title === `Nightly report: ${reply}`);
      assert.ok(item, "the notification is in the inbox");
      assert.equal(item.kind, "workflow");
      assert.equal(item.from, workflow.name);
      assert.equal(item.unread, true);
      assert.equal(item.body, `The full reply:\n${reply}`);
      assert.ok(inbox.unread >= 1);

      // A second run delivers a second item; the first keeps its id.
      await startRun(workspaceSlug, workflow.id);
      await waitFor("the second notifying run", async () => {
        const runs = (await api(`/workflows/${workflow.id}/runs`, { workspace: workspaceSlug })).data.runs;
        return runs.length === 2 && runs[0].status !== "running" ? runs : null;
      });
      const inboxAgain = (await api(`/inbox?workspace=${workspaceSlug}`)).data;
      const items = inboxAgain.items.filter((entry) => entry.title === `Nightly report: ${reply}`);
      assert.equal(items.length, 2);
      assert.ok(items.every((entry) => entry.kind === "workflow"));

      await api(`/workflows/${workflow.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
    });

    await t.test("a webhook output node calls a URL and records the answer", async () => {
      // The call's target: this workflow's own webhook link, so the node has a
      // real endpoint to POST to and the answer comes back as JSON.
      const target = await createWorkflow(workspaceSlug, {
        name: `Hook target ${randomUUID()}`,
        graph: {
          nodes: [{ id: "trigger", name: "Webhook trigger", config: { kind: "webhook" } }],
          edges: [],
        },
      });
      const secret = (
        await api(`/workflows/${target.id}/webhook`, { workspace: workspaceSlug, method: "POST" })
      ).data.webhook;
      assert.ok(secret.secret);

      const workflow = await createWorkflow(workspaceSlug, {
        name: `Caller ${randomUUID()}`,
        graph: {
          nodes: [
            manualNode,
            {
              id: "call",
              name: "Webhook call",
              config: {
                kind: "output",
                type: "webhook",
                url: `${baseUrl}${secret.path}/${secret.secret}`,
                method: "POST",
                apiKey: "",
                body: '{"hello": "from a workflow"}',
              },
            },
          ],
          edges: [{ from: "trigger", to: "call" }],
        },
      });

      const started = await startRun(workspaceSlug, workflow.id);
      const ended = (id, runId) =>
        waitFor("the call to be recorded", async () => {
          const found = await runDetail(workspaceSlug, id, runId);
          return found.run.status !== "running" && found;
        });
      const detail = await ended(workflow.id, started.id);
      assert.equal(detail.run.status, "completed");

      const node = detail.nodes.find((n) => n.nodeId === "call");
      assert.equal(node.kind, "output");
      assert.equal(node.status, "completed");
      assert.equal(node.input, '{"hello": "from a workflow"}');
      const result = JSON.parse(node.output);
      assert.equal(result.type, "webhook");
      assert.equal(result.status, 202);
      assert.match(result.body, /"run"/);
      assert.ok(detail.logs.some((entry) => entry.message === "Webhook call completed · HTTP 202"));

      // The call really happened: the target workflow has a run of its own.
      const targetRuns = await waitFor("the target's run", async () => {
        const found = (await api(`/workflows/${target.id}/runs`, { workspace: workspaceSlug })).data.runs;
        return found.length ? found : null;
      });
      assert.equal(targetRuns[0].trigger, "webhook");
      assert.equal(targetRuns[0].status, "completed");

      // A non-2xx answer fails the node, and the run with it.
      const failing = await createWorkflow(workspaceSlug, {
        name: `Failing call ${randomUUID()}`,
        graph: {
          nodes: [
            manualNode,
            {
              id: "call",
              name: "Webhook call",
              config: {
                kind: "output",
                type: "webhook",
                url: `${baseUrl}/api/workspaces/${workspaceSlug}/workflows`,
                method: "POST",
                apiKey: "",
                body: '{"name": "Invalid", "graph": {"nodes": [], "edges": []}}',
              },
            },
          ],
          edges: [{ from: "trigger", to: "call" }],
        },
      });
      const failedRun = await startRun(workspaceSlug, failing.id);
      const failed = await ended(failing.id, failedRun.id);
      assert.equal(failed.run.status, "failed");
      // The call carries no sign-in cookie, so the guard answers 401 — any
      // non-2xx answer fails the node, with the reason it got.
      const failedNode = failed.nodes.find((n) => n.nodeId === "call");
      assert.equal(failedNode.status, "failed");
      assert.match(failedNode.error, /HTTP 4\d\d · /);

      await api(`/workflows/${workflow.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
      await api(`/workflows/${failing.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
      await api(`/workflows/${target.id}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });
    });

  } finally {
    if (workspaceIds.length) {
      await sql.begin(async (tx) => {
        // Tasks reference the workspace without a cascade, and their activity
        // rows cascade from them; the rest follows the workspaces themselves.
        await tx`delete from tasks where workspace_id in ${tx(workspaceIds)}`;
        await tx`delete from sessions where workspace_id in ${tx(workspaceIds)}`;
        await tx`delete from agents where workspace_id in ${tx(workspaceIds)}`;
        await tx`delete from workspaces where id in ${tx(workspaceIds)}`;
      });
    }
    if (userId) await sql`delete from users where id = ${userId}`;
    for (const id of otherUserIds) await sql`delete from users where id = ${id}`;
  }
});
