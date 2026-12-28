// The plan limits `list_agents` reports (`app/lib/server/agent-limits.ts`):
// which of a provider's windows apply to an agent's model, the `limited` flag
// and its note, and the bounded wait for the usage read. No database and no
// network: the catalog and the usage are handed in.
import "./helpers/env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

const limits = await import("../src/server/agent-limits.ts");
const { limitAppliesTo } = await import("../src/server/model-secret-choice.ts");

/** One usage window, as `model-usage.ts` parses it. */
const window = (id, label, percent, { limited = percent >= 100, resetsAt = null } = {}) => ({
  id,
  label,
  percent,
  resetsAt,
  limited,
});

const NOW = "2026-11-18T12:00:00.000Z";

/** A provider read, as `ProviderUsage` carries it. */
const providerUsage = (overrides) => ({
  provider: "anthropic",
  name: "Claude",
  state: "ok",
  plan: "Claude subscription",
  windows: [],
  message: null,
  checkedAt: NOW,
  ...overrides,
});

const claudeUsage = providerUsage({
  windows: [
    window("five_hour", "5-hour", 100, { resetsAt: "2026-11-18T17:00:00.000Z" }),
    window("seven_day", "Weekly", 40),
    window("model_scoped:Opus", "Weekly · Opus", 100),
  ],
});

const codexUsage = providerUsage({
  provider: "openai",
  name: "Codex",
  plan: "ChatGPT plan",
  windows: [window("primary_window", "Weekly", 22)],
});

/** A provider the account has no credential for: unknown, so no room. */
const openCodeUsage = providerUsage({
  provider: "opencode-go",
  name: "OpenCode Go",
  plan: null,
  state: "not-configured",
  windows: [],
  message: "No OpenCode Go API key in this workspace.",
});

const catalog = [
  {
    id: "claude-agent-sdk",
    name: "Claude Agent SDK",
    description: "",
    models: [
      { id: "claude-opus-5-5", name: "Claude Opus 5.5", provider: "anthropic" },
      { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", provider: "anthropic" },
    ],
  },
  {
    id: "codex-sdk",
    name: "Codex SDK",
    description: "",
    models: [{ id: "gpt-6.3-astra", name: "GPT-6.3-Astra", provider: "openai" }],
  },
  {
    id: "pi-coding-agent",
    name: "Pi",
    description: "",
    models: [{ id: "glm-5", name: "GLM-5", provider: "opencode-go" }],
  },
  {
    id: "scripted",
    name: "Scripted (test)",
    description: "",
    models: [{ id: "scripted", name: "Scripted" }],
  },
];

const SONNET = { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" };
const OPUS = { id: "claude-opus-5-5", name: "Claude Opus 5.5" };

const agent = (id, runtimes) => ({
  id,
  name: id,
  description: "",
  role: "worker",
  instructions: "",
  runtimes,
  isDefault: false,
  sandbox: true,
  createdAt: NOW,
  updatedAt: NOW,
  issues: [],
});

test("a per-model window applies only to the model it names", () => {
  const opus = window("model_scoped:Opus", "Weekly · Opus", 100);
  assert.equal(limitAppliesTo(OPUS, opus), true);
  assert.equal(limitAppliesTo(SONNET, opus), false);
  // Claude's fixed per-model windows name their model the same way.
  assert.equal(limitAppliesTo(OPUS, window("seven_day_opus", "Weekly · Opus", 100)), true);
  assert.equal(limitAppliesTo(SONNET, window("seven_day_opus", "Weekly · Opus", 100)), false);
  // Plan-wide windows apply to every model.
  assert.equal(limitAppliesTo(SONNET, window("five_hour", "5-hour", 12)), true);
  assert.equal(limitAppliesTo(SONNET, window("seven_day", "Weekly", 12)), true);
  // A per-model window that names nothing can't be matched, so it applies.
  assert.equal(limitAppliesTo(SONNET, window("model_scoped:", "Weekly · ", 12)), true);
});

test("limitsForModel reports an agent whose window is used up, and says which", () => {
  const sonnet = limits.limitsForModel(SONNET, claudeUsage);
  assert.equal(sonnet.provider, "anthropic");
  assert.equal(sonnet.name, "Claude");
  assert.equal(sonnet.plan, "Claude subscription");
  assert.equal(sonnet.state, "ok");
  assert.equal(sonnet.limited, true);
  // The Opus window doesn't stop a Sonnet agent, so it isn't reported.
  assert.deepEqual(
    sonnet.windows.map((entry) => entry.label),
    ["5-hour", "Weekly"]
  );
  assert.match(sonnet.note, /^Claude's 5-hour limit is used up until 2026-11-18T17:00:00\.000Z/);

  // The Opus window is the one that stops an Opus agent.
  const opus = limits.limitsForModel(
    OPUS,
    providerUsage({ windows: [window("model_scoped:Opus", "Weekly · Opus", 100)] })
  );
  assert.equal(opus.limited, true);
  assert.match(opus.note, /Weekly · Opus limit is used up, so runs that need Claude are refused/);
});

test("an agent with room keeps the provider's note and reports no limit", () => {
  const usage = providerUsage({
    windows: [window("five_hour", "5-hour", 74, { resetsAt: "2026-11-18T17:00:00.000Z" })],
    message: "Runs use the workspace's API key while one is set, so they don't count against these limits.",
  });
  const sonnet = limits.limitsForModel(SONNET, usage);
  assert.equal(sonnet.limited, false);
  assert.equal(sonnet.windows.length, 1);
  assert.match(sonnet.note, /don't count against these limits/);
  assert.equal(
    limits.limitsForModel(SONNET, providerUsage({ windows: [window("five_hour", "5-hour", 20)] })).note,
    null
  );
});

test("states without windows are reported, and unknown usage as null", () => {
  const key = limits.limitsForModel({ id: "gpt-6.3-astra", name: "GPT-6.3-Astra" }, {
    ...codexUsage,
    state: "no-limits",
    plan: "API key",
    windows: [],
    message: "Runs bill your OpenAI API account per token, so there are no plan limits to show.",
  });
  assert.equal(key.state, "no-limits");
  assert.equal(key.limited, false);
  assert.deepEqual(key.windows, []);
  assert.match(key.note, /no plan limits/);

  const missing = limits.limitsForModel(SONNET, providerUsage({
    state: "not-configured",
    windows: [],
    message: "No Claude Code OAuth token in this workspace.",
  }));
  assert.equal(missing.limited, false);
  assert.match(missing.note, /No Claude Code OAuth token/);

  assert.equal(limits.limitsForModel(SONNET, null), null);
});

test("agentLimitsFrom follows each agent's first usable runtime", () => {
  const usage = { providers: [claudeUsage, codexUsage, openCodeUsage] };
  const reported = limits.agentLimitsFrom(
    [
      agent("claude-agent", [{ runtime: "claude-agent-sdk", model: "claude-opus-5-5" }]),
      agent("codex-agent", [{ runtime: "codex-sdk", model: "gpt-6.3-astra" }]),
      // Its primary is gone from the catalog, so the fallback is what runs.
      agent("fallback", [
        { runtime: "gone", model: "whatever" },
        { runtime: "codex-sdk", model: "gpt-6.3-astra" },
      ]),
      // Claude is used up, but the fallback's plan has room: it can still run.
      agent("claude-then-codex", [
        { runtime: "claude-agent-sdk", model: "claude-opus-5-5" },
        { runtime: "codex-sdk", model: "gpt-6.3-astra" },
      ]),
      // A fallback whose plan is unknown is no room at all.
      agent("claude-then-nothing", [
        { runtime: "claude-agent-sdk", model: "claude-opus-5-5" },
        { runtime: "pi-coding-agent", model: "glm-5" },
      ]),
      // A runtime no provider serves, and one with nothing left: no limits.
      agent("scripted", [{ runtime: "scripted", model: "scripted" }]),
      agent("stale", [{ runtime: "gone", model: "whatever" }]),
    ],
    catalog,
    usage
  );

  assert.equal(reported.get("claude-agent").limited, true);
  assert.equal(reported.get("codex-agent").provider, "openai");
  assert.equal(reported.get("codex-agent").limited, false);
  assert.equal(reported.get("fallback").provider, "openai");
  assert.equal(reported.get("claude-then-codex").provider, "anthropic");
  assert.equal(reported.get("claude-then-codex").limited, false);
  assert.match(reported.get("claude-then-codex").note, /move on to GPT-6\.3-Astra on Codex, which has room/);
  assert.equal(reported.get("claude-then-nothing").provider, "anthropic");
  assert.equal(reported.get("claude-then-nothing").limited, true);
  assert.equal(reported.has("scripted"), false);
  assert.equal(reported.has("stale"), false);
  // Without the catalog's match for the model, nothing is reported.
  assert.equal(limits.agentLimitsFrom([agent("a", [])], catalog, usage).size, 0);
});

test("with several model secrets an agent has the limits of the one with the most room", () => {
  const secret = (label, name = "CLAUDE_CODE_OAUTH_TOKEN") => ({ id: label, name, label });
  const busy = { ...claudeUsage, secret: secret("Work") };
  const free = providerUsage({ windows: [window("five_hour", "5-hour", 30)], secret: secret("Personal") });
  const key = providerUsage({ state: "no-limits", plan: "API key", secret: secret("Key", "ANTHROPIC_API_KEY") });
  const pi = { ...catalog[2], models: [{ id: "claude-opus-5-5", name: "Claude Opus 5.5", provider: "anthropic" }] };
  const of = (providers, runtime = "claude-agent-sdk") =>
    limits
      .agentLimitsFrom([agent("a", [{ runtime, model: "claude-opus-5-5" }])], [catalog[0], pi], { providers })
      .get("a");

  const open = of([busy, free]);
  assert.equal(open.limited, false);
  assert.deepEqual(open.windows.map((entry) => entry.percent), [30]);
  assert.match(open.note, /limits of "Personal", the one with the most room of the user's 2 Claude model secrets/);

  // An API key takes over when every plan is used up.
  assert.deepEqual([of([busy, key]).limited, of([busy, key]).plan], [false, "API key"]);

  const later = { ...claudeUsage, windows: [window("five_hour", "5-hour", 100, { resetsAt: "2199-01-02T00:00:00.000Z" })] };
  const sooner = { ...claudeUsage, windows: [window("five_hour", "5-hour", 100, { resetsAt: "2199-01-01T00:00:00.000Z" })] };
  const full = of([{ ...later, secret: secret("Work") }, { ...sooner, secret: secret("Personal") }]);
  assert.equal(full.limited, true);
  assert.match(full.note, /^All of the user's 2 Claude model secrets are used up, and "Personal" resets first\. Claude's 5-hour limit is used up until 2199-01-01/);

  // Pi can't sign in with a Claude Code token, so its plan says nothing about Pi.
  assert.equal(of([free], "pi-coding-agent"), undefined);
  assert.equal(of([free, key], "pi-coding-agent").plan, "API key");
});

test("agentLimits never throws and stops waiting for a slow usage read", async () => {
  const agents = [agent("a", [{ runtime: "claude-agent-sdk", model: "claude-sonnet-5-5" }])];
  const usage = { providers: [claudeUsage] };

  const read = await limits.agentLimits("workspace", agents, { catalog, usage: async () => usage });
  assert.equal(read.get("a").limited, true);

  // Slower than the wait: the agent is listed without limits, not an error.
  let landed = false;
  const slow = await limits.agentLimits("workspace", agents, {
    catalog,
    waitMs: 20,
    usage: () =>
      new Promise((resolve) =>
        setTimeout(() => {
          landed = true;
          resolve(usage);
        }, 150)
      ),
  });
  assert.equal(slow.size, 0);
  assert.equal(landed, false);

  // A failed read is the same: no limits, no error.
  const failed = await limits.agentLimits("workspace", agents, {
    catalog,
    usage: async () => {
      throw new Error("Anthropic unreachable");
    },
  });
  assert.equal(failed.size, 0);

  // No worker agents: no usage read at all.
  let readUsage = false;
  const none = await limits.agentLimits("workspace", [], {
    catalog,
    usage: async () => {
      readUsage = true;
      return usage;
    },
  });
  assert.equal(none.size, 0);
  assert.equal(readUsage, false);
});
