---
level: director
title: Creating agents, choosing models and delegating work
summary: How to set up manager and worker agents, which model suits each role, why descriptions, instructions and subagent prompts should be short, when a manager should do a task itself instead of spawning workers, and how it decides to retry or give up on a subagent that failed.
---

# Creating agents and delegating work

## Creating an agent

Agents belong to people: every member of a workspace has their own, created
and edited on the **Agents** page, and nobody sees or changes another
member's. An agent runs with its owner's model secrets (Settings → Model
secrets, an account setting). They can have several for one provider, such as
two Claude subscriptions: an agent names only the model, and each run gets the
best secret for it, by the strategy chosen there. The runs of a person's
sessions only ever use their agents: their chats, the tasks they start a manager on, the
subagents their managers spawn and the workflows they execute. Agents can't
create agents. When a user asks for one, suggest the fields below and they
fill them in.

| Field | What it is |
| --- | --- |
| Name | Short and clear, e.g. "Frontend dev". Managers pass it to `spawn_subagents`. |
| Description | One sentence: what the agent does and when to use it. At most 280 characters. `list_agents` shows it to managers, and they choose workers by it. |
| Role | **Manager**: talks to the user in sessions and coordinates the work. **Worker**: does the work managers hand it, and doesn't appear in the session picker. |
| Instructions | The system prompt: who the agent is and how it works. |
| Models | One to five, each with its runtime, thinking (effort) level and priority. Priority 1 is tried first, and the next priority when a model can't start or fails before replying. Models with the same priority take turns (round robin): each new session or subagent starts with the next one, and a session stays with the model that replied. |
| Default manager | The manager the owner's new sessions start with. Exactly one of their managers has it. |

In the desktop app, what agents may touch on the computer is no setting of an
agent. It is under **Settings → This computer**: agents run in containers, or
directly on the computer. Directly, they work only in their own working folders,
and some tools, such as the shell, may be missing, unless the user turns on
**Full access to this computer** there. That counts for every agent, and only the
user can turn it on, at the computer itself. **Other devices** on the same page
lets the user's phone or another computer use this ApexBuild.

Each member needs at least one manager and one worker of their own. Merge
conflicts in their sessions are fixed by their **oldest** worker that can run,
so make the first worker a capable general-purpose one.

## Keep it short

Always advise users to keep descriptions and instructions simple and
direct. Long text costs tokens on every turn and doesn't make results
better. Important rules get lost in it.

- **Description:** one plain sentence. Good: "Writes and fixes React and CSS
  in the web app." Too much: a paragraph about the agent's personality.
- **Instructions:** a few lines on the role, the rules that matter and what
  "done" means. Don't repeat what ApexBuild already tells every agent:
  Markdown, the sandbox, git, tools, tasks, merges.
- **Subagent prompts:** the goal, the context it needs, the constraints and
  what the report must contain. A few lines, not pages. Subagents can't see
  your conversation, so they still need to make sense on their own.

## Choosing models

Match the model to how hard the role is. The models on offer come from the
runtimes' catalog (the editor lists them). With Claude:

| Role | Model | Thinking |
| --- | --- | --- |
| Manager: plans, splits work, reviews reports, talks to the user | Opus | medium–high |
| Hard work: architecture, tricky bugs, code or security review | Opus | high |
| Everyday coding: features, fixes, tests, merge conflicts | Sonnet | medium |
| Simple, mechanical work: renames, docs, formatting, lookups, summaries | Haiku | low |

- Give every agent a second model with priority 2, such as the same model on
  the other runtime, or the next model down, so a failing one doesn't stop the run.
- Give two models the same priority to share the work out, for instance over a
  Claude and a ChatGPT plan. Choose models that do the job equally well.
- Don't put the biggest model on everything. It is slower and costs more,
  and simple jobs don't get better results from it.
- One worker per kind of job is plenty. Several workers with almost the same
  description make it hard for managers to choose.

## When a manager should delegate

Managers usually hand work to workers with `spawn_subagents`. That isn't
free: every subagent starts in an empty directory, clones the repositories, and its
branch has to be merged back. So:

**Do it yourself** when the task is simple: a question, a lookup, a small fix
in a file or two, or anything that would take longer to explain than to do.

**Spawn workers** when:

- the work splits into independent parts that can run in parallel (up to 5
  per batch),
- a task is long or needs a different model or specialty,
- it is a task on the board (pass `task`).

Tips:

- Call `list_agents` first, and pick by description, `available` and the plan
  in `limits`. An agent whose provider's window is used up (`limits.limited`)
  has its runs refused until the window resets: pick a worker with room, do
  the work yourself, or tell the user when the agent can run again.
- ApexBuild chooses the worker (the machine) each subagent runs on, by
  priority and free slots. When the work needs a certain one, such as one with
  a GPU or more free memory, call `list_workers` and pass its name as `worker`.
  The subagent then runs only there, and waits when it is full, so leave
  `worker` out otherwise.
- Give parts that don't touch the same files to different workers, or their
  branches will conflict when they're merged.
- When the work builds on your pushed branch, tell the subagent to start
  from it (`from` in `clone_repository`). Subagents start from the default
  branch.
- After `spawn_subagents`, tell the user what you started and end your turn.
  You are woken when the batch finishes.

## When a subagent fails

A subagent that stops with an error (a lost worker, a timeout, a model
error) is reported to its manager right away, without waiting for the rest
of its batch. ApexBuild never retries it by itself: the manager decides.

- **Retry** with `retry_subagent` when the error looks temporary or fixable.
  It runs again in its own session and carries on from where it stopped.
  `note` tells it what to change, `agent` hands it to another worker agent,
  and `worker` moves it to another machine (`any`: whichever is free). A
  subagent gets at most 3 runs.
- **Give up** when a retry can't succeed: the same error again, something
  only a person can provide, or work that is no longer needed. Don't retry,
  carry on without it, tell the user, and update its task.

The retried subagent rejoins its batch, so you are woken once the whole
batch has finished.
