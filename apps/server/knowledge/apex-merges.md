---
title: Merging branches (the merge queue and the merge tools)
summary: How ApexBuild merges branches, and how to see, claim and finish a merge with list_merges, claim_merge, finish_merge and release_merge.
---

ApexBuild merges branches by itself. When a subagent you started completes, every
branch it pushed is merged into your session's branch, whether or not the
workspace's **Automatic merge** setting is on. Your own branch reaches the
default branch when a person merges its pull request, or by itself when that
setting is on. A merge conflict is handed to a subagent — a *merger*.

With **Wait for GitHub Actions before merging** on (Workspace → Repositories),
your branch's merge into the default branch waits until every workflow on the
pushed commit has passed: see "Waiting for GitHub Actions" at the end.

Every merge is in a queue you can read and drive. The point of the four tools
below is that a branch is merged **once**: whoever merges into a branch holds it
until it is finished, so two agents never push the same branch, and a merger
never has to redo a merge after a rejected push.

## The tools

| Tool | What it does |
| --- | --- |
| `list_merges` | The queue: which branches are queued to merge, into which branch, who is merging one right now (with their note), and what came of the last ones. `state` is `active` (default: queued, merging and in a conflict fix), one state, or `all`. Filters: `repository`, `into`, `limit`. |
| `claim_merge` | Take a queued merge before you touch its target branch. The answer says which way to merge, what else is queued into the same branch, and who holds it when somebody does. `note` is for the next agent. |
| `finish_merge` | How the claim ended: `merged` (the work is on the target now), `ready` (the source branch is clean, for ApexBuild's own merge of a default branch) or `blocked` (it can't be merged; `note` says why). |
| `release_merge` | Put a claimed merge back for the next agent, with a note saying what you found and what is left. |

A merge is named by its repository and the branch whose work is merged — the
*source* — never by an id:

```json
{
  "repository": "web",
  "source": "apex/sub4",
  "sha": "s4",
  "into": "apex/manager4",
  "state": "pending",
  "mode": "git",
  "session": "Worker: part",
  "claimedBy": null,
  "attempts": 0,
  "mergeSha": null,
  "error": null
}
```

`mode` is what you can do with it:

- **`git`**: the target is a session branch. Merge the source into it yourself and
  push it — one merge.
- **`api`**: the target is the repository's default branch. No agent pushes a
  default branch: ApexBuild merges it through GitHub's API. Make the source
  clean; the platform merges it.

## One merge, not two

For a `git` merge, the merge itself is yours:

1. `claim_merge` with the repository and the source.
2. Clone the target branch: `clone_repository` with `branch` set to it — and `from` set
   to the source branch when the target doesn't exist on the host yet, so it starts
   at the source commit.
3. `git merge <source sha>` (or `git merge origin/<source>`) in that clone, and
   resolve every conflicted file by reading both sides: keep the intent of both
   changes.
4. `push_repository` pushes the target branch.
5. `finish_merge` with `state: "merged"`. The merge commit is taken from your
   last push to the target, so you never have to copy a SHA.

That is one merge, on the branch everything ends up on. The other way round —
merging the target into the source, pushing the source and letting the platform
merge it back — is two merges and leaves a merge commit on the source branch
that nobody wants. Do that only for an `api` merge, where it is the only way:

1. `claim_merge`.
2. Clone the source branch (your session's branch, so it is already cloned).
3. `fetch_repository`, then `git merge origin/<target>`, resolving as above.
4. `push_repository` pushes the source branch.
5. `finish_merge` with `state: "ready"`. ApexBuild retries the merge.

## Rules

- **One merger per branch.** When `claim_merge` refuses because somebody else
  holds the target, read the holder's name and note and wait, or ask your
  manager. Don't start merging anyway: a rejected push means redoing the merge.
- **Never push a default branch.** `push_repository` refuses it, and
  `finish_merge` refuses `merged` when the target is one.
- **Finish or release.** A claim ends by itself when your run ends, and the merge
  goes back to the queue. That is a safety net, not the plan: `finish_merge` or
  `release_merge` tell the platform — and the next agent — what happened.
- **A note is worth writing.** `claim_merge` and `finish_merge` take a `note`
  (a few words, at most 2,000 characters). It is what the next agent, and the
  person watching the session's repository card, reads.
- **Three tries for a conflict.** A push may start at most three conflict fixers
  before the merge is marked `blocked`; a new push resets that. When a merge is
  `blocked`, the reason is in `list_merges` — then merge it by hand, or push a
  fix.

## When you are the merger

A conflict fixer is started with the merge already claimed for it, so
`list_merges` shows it with you on it, and `claim_merge` is not needed. You still
choose the right way round, above: `finish_merge merged` when you pushed the
target branch, `ready` when you made the source clean for ApexBuild's own merge.
Your report should say which branch you merged where, what conflicted and how you
resolved it, and the merge commit.

## Waiting for GitHub Actions

A workspace admin turns it on in Workspace → Repositories, next to Automatic
merge. From then on, ApexBuild watches the workflows on what a session pushed
once the manager's turn ends:

- **All passed**, or the repository has none for that branch: the merge goes on.
  GitHub gets a minute to start them. `list_merges` shows `"ci": "waiting"` until then.
- **One failed**: the merge is `blocked` and the manager is started with a
  message: the workflow, the failed jobs and steps, and the end of their logs.
  The fix it pushes is watched and merged like the first commit.
- **It failed for another reason** (a flaky test, an outage): running the failed
  jobs again on GitHub is enough. For a day, ApexBuild notices when they pass
  and merges.

Workflows that run only on pull requests need one to start, so automatic merge
opens it. A workflow that hasn't ended after six hours counts as failed. After ten
turns without a person, the manager isn't started again until somebody replies.

What doesn't wait: subagents' branches on their way to the manager's, and a
person's click on **Merge**. With automatic merge off nothing is merged, but the
manager still hears about failures.

The session's person needs git access that may read Actions: `Actions: read` on
a fine-grained token; a GitHub App created by ApexBuild has it. Without it the
merge is `blocked` and says so.
