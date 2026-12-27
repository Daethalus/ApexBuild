// Pull requests through the GitHub API (docs/pull-requests.md). Everything
// here runs against a fake `fetch`: the functions take a token, and these
// tests pin the requests they make and how GitHub's answers are read.
import "./helpers/env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

import { mergeConflictPrompt } from "../src/server/agent-environment.ts";
import {
  branchSha,
  createBranch,
  createPullRequest,
  deleteBranch,
  findPullRequest,
  getPullRequest,
  GitHubAppError,
  hasConflicts,
  mergeBranch,
  mergePullRequest,
} from "../src/server/github-app.ts";

/** A fake `fetch` answering with `respond(call)` and recording every request. */
function fakeFetch(respond) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    let body;
    if (typeof init.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = Object.fromEntries(new URLSearchParams(init.body));
      }
    }
    const call = { url: new URL(url), init, body };
    calls.push(call);
    const [status, response] = respond(call);
    return new Response(response === undefined ? null : JSON.stringify(response), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  };
  return { fetch, calls };
}

const auth = { token: "ghs_installation_token" };

/** A pull request as GitHub returns it, reduced to what ApexBuild reads. */
const pullRequest = (extra = {}) => ({
  number: 12,
  html_url: "https://github.com/acme/web/pull/12",
  title: "Add search",
  state: "open",
  draft: false,
  merged_at: null,
  mergeable: true,
  mergeable_state: "clean",
  head: { ref: "apex/1234abcd" },
  base: { ref: "main" },
  ...extra,
});

test("createPullRequest posts head, base, title and body to api.github.com", async () => {
  const { fetch, calls } = fakeFetch(() => [201, pullRequest()]);
  const pr = await createPullRequest(auth, {
    owner: "acme",
    repo: "web",
    head: "apex/1234abcd",
    base: "main",
    title: "Add search",
    body: "Opened by ApexBuild.",
  }, { fetch });

  assert.equal(calls.length, 1);
  const { url, init, body } = calls[0];
  assert.equal(url.origin, "https://api.github.com");
  assert.equal(url.pathname, "/repos/acme/web/pulls");
  assert.equal(init.method, "POST");
  assert.equal(init.headers.Authorization, "Bearer ghs_installation_token");
  assert.deepEqual(body, {
    title: "Add search",
    head: "apex/1234abcd",
    base: "main",
    body: "Opened by ApexBuild.",
  });
  assert.equal(pr.number, 12);
  assert.equal(pr.state, "open");
  assert.equal(pr.merged, false);
});

test("createPullRequest turns GitHub's refusal into a message", async () => {
  const { fetch } = fakeFetch(() => [
    422,
    { message: "Validation Failed", errors: [] },
  ]);
  await assert.rejects(
    createPullRequest(auth, {
      owner: "acme",
      repo: "web",
      head: "apex/1234abcd",
      base: "main",
      title: "Add search",
    }, { fetch }),
    (err) => {
      assert.ok(err instanceof GitHubAppError);
      assert.equal(err.status, 422);
      assert.match(err.message, /didn't open the pull request: Validation Failed/);
      return true;
    }
  );
});

/** What `createPullRequest` throws when GitHub answers 422 with `body`. */
async function refusal(body, branches = { head: "apex/1234abcd", base: "main" }) {
  const { fetch } = fakeFetch(() => [422, body]);
  try {
    await createPullRequest(auth, { owner: "acme", repo: "web", title: "Add search", ...branches }, { fetch });
  } catch (err) {
    assert.ok(err instanceof GitHubAppError);
    assert.equal(err.status, 422);
    return err.message;
  }
  assert.fail("createPullRequest should have thrown");
}

test("createPullRequest says why GitHub refused, not just 'Validation Failed'", async () => {
  // GitHub's answers, as the REST API sends them.
  assert.match(
    await refusal({
      message: "Validation Failed",
      errors: [{ resource: "PullRequest", code: "custom", message: "No commits between main and apex/1234abcd" }],
    }),
    /apex\/1234abcd has no commits that main doesn't/
  );
  assert.match(
    await refusal({
      message: "Validation Failed",
      errors: [{ resource: "PullRequest", field: "head", code: "invalid" }],
    }),
    /the branch apex\/1234abcd isn't on GitHub/
  );
  assert.match(
    await refusal({
      message: "Validation Failed",
      errors: [{ resource: "PullRequest", field: "base", code: "invalid" }],
    }),
    /the base branch main isn't on GitHub/
  );
  assert.match(
    await refusal(
      { message: "Validation Failed", errors: [{ resource: "PullRequest", code: "custom", message: "No commits between main and main" }] },
      { head: "main", base: "main" }
    ),
    /the session's branch is main, the same as its base branch/
  );
  // A token without `contents`: GitHub can't read the branches.
  assert.match(
    await refusal({
      message: "Validation Failed",
      errors: [{ resource: "PullRequest", code: "custom", message: "not all refs are readable" }],
    }),
    /the token can't read apex\/1234abcd or main\. It needs read access to the repository's contents/
  );
  // Anything else: GitHub's own details after the message.
  assert.match(
    await refusal({
      message: "Validation Failed",
      errors: [
        { resource: "PullRequest", code: "custom", message: "A pull request already exists for acme:apex/1234abcd." },
      ],
    }),
    /Validation Failed: A pull request already exists for acme:apex\/1234abcd\./
  );
  assert.match(
    await refusal({ message: "Validation Failed", errors: [{ resource: "PullRequest", field: "title", code: "missing_field" }] }),
    /Validation Failed: title is missing field/
  );
});

test("findPullRequest asks for the open pull request from one head", async () => {
  const { fetch, calls } = fakeFetch(() => [200, [pullRequest()]]);
  const pr = await findPullRequest(auth, {
    owner: "acme",
    repo: "web",
    head: "apex/1234abcd",
    base: "main",
  }, { fetch });

  const { url } = calls[0];
  assert.equal(url.pathname, "/repos/acme/web/pulls");
  assert.equal(url.searchParams.get("head"), "acme:apex/1234abcd");
  assert.equal(url.searchParams.get("base"), "main");
  assert.equal(url.searchParams.get("state"), "open");
  assert.equal(pr?.number, 12);

  const empty = fakeFetch(() => [200, []]);
  assert.equal(
    await findPullRequest(auth, { owner: "acme", repo: "web", head: "x" }, { fetch: empty.fetch }),
    null
  );
});

test("getPullRequest reads the state, mergeability and branches", async () => {
  const { fetch, calls } = fakeFetch(() => [
    200,
    pullRequest({ mergeable: false, mergeable_state: "dirty" }),
  ]);
  const pr = await getPullRequest(auth, { owner: "acme", repo: "web", number: 12 }, { fetch });
  assert.equal(calls[0].url.pathname, "/repos/acme/web/pulls/12");
  assert.equal(pr.number, 12);
  assert.equal(pr.head, "apex/1234abcd");
  assert.equal(pr.base, "main");
  assert.equal(pr.mergeable, false);
  assert.equal(pr.mergeableState, "dirty");
  assert.equal(pr.merged, false);

  const merged = fakeFetch(() => [
    200,
    pullRequest({ state: "closed", merged_at: "2026-11-24T10:00:00Z" }),
  ]);
  const closed = await getPullRequest(auth, { owner: "acme", repo: "web", number: 12 }, {
    fetch: merged.fetch,
  });
  assert.equal(closed.state, "closed");
  assert.equal(closed.merged, true);

  const gone = fakeFetch(() => [404, { message: "Not Found" }]);
  await assert.rejects(
    getPullRequest(auth, { owner: "acme", repo: "web", number: 12 }, { fetch: gone.fetch }),
    (err) => err instanceof GitHubAppError && err.status === 404
  );
});

test("a 405 saying it is not mergeable is a conflict; a rule blocking it is not", async () => {
  const conflict = () => [405, { message: "Pull Request is not mergeable" }];
  const blocked = () => [405, { message: 'Required status check "ci" is expected.' }];
  const first = fakeFetch(conflict);
  const result = await mergePullRequest(auth, { owner: "acme", repo: "web", number: 12, method: "squash" }, {
    fetch: first.fetch,
  });
  assert.equal(first.calls[0].url.pathname, "/repos/acme/web/pulls/12/merge");
  assert.equal(first.calls[0].init.method, "PUT");
  assert.deepEqual(first.calls[0].body, { merge_method: "squash" });
  assert.deepEqual(result, {
    merged: false,
    reason: "conflict",
    message: "The branch conflicts with the base branch.",
  });

  const second = fakeFetch(blocked);
  const refused = await mergePullRequest(auth, { owner: "acme", repo: "web", number: 12 }, {
    fetch: second.fetch,
  });
  assert.equal(refused.merged, false);
  assert.equal(refused.reason, "blocked");
  assert.match(refused.message, /Required status check/);
});

test("merging answers with the merge commit, or why GitHub couldn't", async () => {
  const merged = fakeFetch(() => [200, { merged: true, sha: "abc1234", message: "Pull Request successfully merged" }]);
  assert.deepEqual(
    await mergePullRequest(auth, { owner: "acme", repo: "web", number: 12 }, { fetch: merged.fetch }),
    { merged: true, sha: "abc1234", message: "Pull Request successfully merged" }
  );

  // 200 with merged: false happens too ("Pull Request is not mergeable").
  const notMerged = fakeFetch(() => [200, { merged: false, message: "Pull Request is not mergeable" }]);
  const conflict = await mergePullRequest(auth, { owner: "acme", repo: "web", number: 12 }, {
    fetch: notMerged.fetch,
  });
  assert.equal(conflict.merged, false);
  assert.equal(conflict.reason, "conflict");

  const moved = fakeFetch(() => [409, { message: "Head branch was modified." }]);
  const retry = await mergePullRequest(auth, { owner: "acme", repo: "web", number: 12 }, {
    fetch: moved.fetch,
  });
  assert.equal(retry.merged, false);
  assert.equal(retry.reason, "not-ready");

  // Rate limits and 5xx stay errors: they aren't about the pull request.
  const down = fakeFetch(() => [502, { message: "Bad gateway" }]);
  await assert.rejects(
    mergePullRequest(auth, { owner: "acme", repo: "web", number: 12 }, { fetch: down.fetch }),
    (err) => err instanceof GitHubAppError && err.status === 502
  );
});

test("hasConflicts tells conflicts from the rules that block a merge", () => {
  const pr = (mergeable, mergeableState) => ({ mergeable, mergeableState });
  assert.equal(hasConflicts(pr(false, "dirty")), true);
  // GitHub hasn't computed it yet: not a conflict to act on.
  assert.equal(hasConflicts(pr(null, "unknown")), false);
  assert.equal(hasConflicts(pr(true, "clean")), false);
  assert.equal(hasConflicts(pr(false, "blocked")), false);
});

test("the conflict fixer's assignment names the branch and the base branch", () => {
  const prompt = mergeConflictPrompt({
    repository: { name: "web", branch: "apex/1234abcd", baseBranch: "main" },
    pullRequest: { number: 12, url: "https://github.com/acme/web/pull/12" },
  });
  assert.match(prompt, /Pull request #12/);
  assert.match(prompt, /apex\/1234abcd/);
  assert.match(prompt, /git merge origin\/main/);
  assert.match(prompt, /push_repository "web"/);
  assert.match(prompt, /Merge, don't rebase/);
  assert.match(prompt, /Never push to main/);
});

test("mergeBranch merges head into base with no pull request, through /merges", async () => {
  const { fetch, calls } = fakeFetch(() => [201, { sha: "merge1234", message: "Merge made by the 'ort' strategy." }]);
  const result = await mergeBranch(auth, {
    owner: "acme",
    repo: "web",
    base: "main",
    head: "apex/1234abcd",
    commitMessage: "Merge apex/1234abcd into main",
  }, { fetch });

  const { url, init, body } = calls[0];
  assert.equal(url.origin, "https://api.github.com");
  assert.equal(url.pathname, "/repos/acme/web/merges");
  assert.equal(init.method, "POST");
  assert.deepEqual(body, {
    base: "main",
    head: "apex/1234abcd",
    commit_message: "Merge apex/1234abcd into main",
  });
  assert.deepEqual(result, {
    merged: true,
    sha: "merge1234",
    message: "Merge made by the 'ort' strategy.",
  });

  // 204: the base branch already has the head's commits.
  const already = fakeFetch(() => [204]);
  assert.deepEqual(
    await mergeBranch(auth, { owner: "acme", repo: "web", base: "main", head: "apex/1234abcd" }, {
      fetch: already.fetch,
    }),
    { merged: true, sha: null, message: "The base branch already has the branch's commits." }
  );
});

test("a refused branch merge tells a conflict from a rule that blocks it", async () => {
  const conflict = fakeFetch(() => [409, { message: "Merge conflict" }]);
  const refused = await mergeBranch(auth, {
    owner: "acme",
    repo: "web",
    base: "main",
    head: "apex/1234abcd",
  }, { fetch: conflict.fetch });
  assert.deepEqual(refused, {
    merged: false,
    reason: "conflict",
    message: "The branch conflicts with the base branch.",
  });

  // Branch protection: a pull request may still merge it, so the caller falls back.
  const protectedBranch = fakeFetch(() => [
    409,
    { message: "At least 1 approving review is required by reviewers with write access." },
  ]);
  const blocked = await mergeBranch(auth, {
    owner: "acme",
    repo: "web",
    base: "main",
    head: "apex/1234abcd",
  }, { fetch: protectedBranch.fetch });
  assert.equal(blocked.merged, false);
  assert.equal(blocked.reason, "blocked");
  assert.match(blocked.message, /approving review/);

  // Rate limits and 5xx stay errors: they aren't about the branch.
  const down = fakeFetch(() => [502, { message: "Bad gateway" }]);
  await assert.rejects(
    mergeBranch(auth, { owner: "acme", repo: "web", base: "main", head: "apex/1234abcd" }, {
      fetch: down.fetch,
    }),
    (err) => err instanceof GitHubAppError && err.status === 502
  );
});

test("the automatic merge's conflict fixer names the branches, not a pull request", () => {
  const prompt = mergeConflictPrompt({
    repository: { name: "web", branch: "apex/1234abcd", baseBranch: "main" },
    pullRequest: null,
  });
  assert.match(prompt, /automatic merge of apex\/1234abcd into main/);
  assert.doesNotMatch(prompt, /Pull request #/);
  assert.match(prompt, /git merge origin\/main/);
  assert.match(prompt, /push_repository "web"/);
  assert.match(prompt, /Never push to main/);
  assert.match(prompt, /ApexBuild retries the merge/);
});

test("a branch merge into a branch that doesn't exist says so; createBranch starts one at a commit", async () => {
  const missing = fakeFetch(() => [404, { message: "Base does not exist" }]);
  const result = await mergeBranch(auth, {
    owner: "acme",
    repo: "web",
    base: "apex/1a2b3c4d",
    head: "0123abcd",
  }, { fetch: missing.fetch });
  assert.deepEqual(result, { merged: false, reason: "missing", message: "Base does not exist" });

  const created = fakeFetch(() => [201, { ref: "refs/heads/apex/1a2b3c4d" }]);
  assert.deepEqual(
    await createBranch(auth, { owner: "acme", repo: "web", branch: "apex/1a2b3c4d", sha: "0123abcd" }, {
      fetch: created.fetch,
    }),
    { created: true }
  );
  assert.equal(created.calls[0].url.href, "https://api.github.com/repos/acme/web/git/refs");
  assert.equal(created.calls[0].init.method, "POST");
  assert.equal(created.calls[0].init.headers.Authorization, "Bearer ghs_installation_token");
  assert.deepEqual(created.calls[0].body, { ref: "refs/heads/apex/1a2b3c4d", sha: "0123abcd" });

  const exists = fakeFetch(() => [422, { message: "Reference already exists" }]);
  assert.deepEqual(
    await createBranch(auth, { owner: "acme", repo: "web", branch: "apex/1a2b3c4d", sha: "0123abcd" }, {
      fetch: exists.fetch,
    }),
    { created: false, reason: "exists", message: "Reference already exists" }
  );
  const refused = fakeFetch(() => [403, { message: "Resource not accessible by integration" }]);
  const blocked = await createBranch(auth, { owner: "acme", repo: "web", branch: "x", sha: "0123abcd" }, {
    fetch: refused.fetch,
  });
  assert.equal(blocked.created, false);
  assert.equal(blocked.reason, "blocked");
  const down = fakeFetch(() => [503, { message: "Unavailable" }]);
  await assert.rejects(
    createBranch(auth, { owner: "acme", repo: "web", branch: "x", sha: "0123abcd" }, { fetch: down.fetch }),
    (err) => err instanceof GitHubAppError
  );
});

test("deleteBranch removes a branch through the git refs API, with its slashes kept", async () => {
  const { fetch, calls } = fakeFetch(() => [204]);
  assert.deepEqual(
    await deleteBranch(auth, { owner: "acme", repo: "web", branch: "apex/1234abcd" }, { fetch }),
    { deleted: true, message: "Deleted apex/1234abcd." }
  );
  const { url, init } = calls[0];
  assert.equal(
    url.href,
    "https://api.github.com/repos/acme/web/git/refs/heads/apex/1234abcd"
  );
  assert.equal(init.method, "DELETE");
  assert.equal(init.headers.Authorization, "Bearer ghs_installation_token");
  assert.equal(init.body, undefined);

  // A branch that is already gone is not a failure: that is what was wanted.
  const notFound = fakeFetch(() => [404, { message: "Not Found" }]);
  assert.deepEqual(
    await deleteBranch(auth, { owner: "acme", repo: "web", branch: "apex/1234abcd" }, {
      fetch: notFound.fetch,
    }),
    { deleted: false, reason: "missing", message: "Not Found" }
  );
  const noRef = fakeFetch(() => [422, { message: "Reference does not exist" }]);
  assert.equal(
    (await deleteBranch(auth, { owner: "acme", repo: "web", branch: "apex/1234abcd" }, {
      fetch: noRef.fetch,
    })).reason,
    "missing"
  );

  // A protected branch, or a token that may not delete refs: the branch stays.
  const refused = fakeFetch(() => [403, { message: "Resource not accessible by integration" }]);
  const blocked = await deleteBranch(auth, { owner: "acme", repo: "web", branch: "apex/1234abcd" }, {
    fetch: refused.fetch,
  });
  assert.equal(blocked.deleted, false);
  assert.equal(blocked.reason, "blocked");
  assert.match(blocked.message, /not accessible/);

  // GitHub being down stays an error.
  const down = fakeFetch(() => [502, { message: "Bad gateway" }]);
  await assert.rejects(
    deleteBranch(auth, { owner: "acme", repo: "web", branch: "apex/1234abcd" }, { fetch: down.fetch }),
    (err) => err instanceof GitHubAppError && err.status === 502
  );
});

test("branchSha reads the commit a branch points at, and null when there is none", async () => {
  const { fetch, calls } = fakeFetch(() => [200, { ref: "refs/heads/apex/1234abcd", object: { sha: "abc1234" } }]);
  assert.equal(
    await branchSha(auth, { owner: "acme", repo: "web", branch: "apex/1234abcd" }, { fetch }),
    "abc1234"
  );
  assert.equal(calls[0].url.pathname, "/repos/acme/web/git/ref/heads/apex/1234abcd");
  assert.equal(calls[0].init.method, "GET");

  const gone = fakeFetch(() => [404, { message: "Not Found" }]);
  assert.equal(
    await branchSha(auth, { owner: "acme", repo: "web", branch: "apex/1234abcd" }, { fetch: gone.fetch }),
    null
  );
  const down = fakeFetch(() => [500, { message: "Internal Server Error" }]);
  await assert.rejects(
    branchSha(auth, { owner: "acme", repo: "web", branch: "apex/1234abcd" }, { fetch: down.fetch }),
    (err) => err instanceof GitHubAppError
  );
});
