// The director's generic GitHub API call: paths, the
// calls that wait for the user's confirmation, the token's permissions and
// the request itself, against a fake `fetch`. No database, no network.
import "./helpers/env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  acceptHeader,
  callGitHubApi,
  canonicalJson,
  confirmedCodes,
  destructiveReason,
  directorPermissions,
  GitHubApiError,
  LOG_TAIL_CHARS,
  newConfirmationCode,
  normalizeConfirmationCode,
  parseGitHubApiPath,
  refusedCall,
  refusedTokenCall,
  requestFingerprint,
} from "../src/server/github-api.ts";

/** A fake `fetch` answering with `respond(call)` and recording every request. */
function fakeFetch(respond) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const call = { url: new URL(url), init, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const answer = respond(call);
    if (answer instanceof Response) return answer;
    const [status, body, headers = {}] = answer;
    return new Response(body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
    });
  };
  return { fetch, calls };
}

const errorOf = (fn) => {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof GitHubApiError, `expected a GitHubApiError, got ${err}`);
    return err.message;
  }
  assert.fail("expected a GitHubApiError");
};

// ---------------------------------------------------------------------------
// Paths

test("a path is relative to api.github.com and names what it addresses", () => {
  const issues = parseGitHubApiPath("/repos/acme/web/issues?state=open&per_page=50");
  assert.equal(issues.path, "/repos/acme/web/issues?state=open&per_page=50");
  assert.deepEqual(issues.target, { kind: "repository", owner: "acme", repo: "web", rest: ["issues"] });

  assert.equal(parseGitHubApiPath("repos/acme/web/pulls/").path, "/repos/acme/web/pulls");
  assert.equal(
    parseGitHubApiPath("https://api.github.com/repos/acme/web/pulls/3").path,
    "/repos/acme/web/pulls/3"
  );
  assert.deepEqual(parseGitHubApiPath("/orgs/acme/teams").target, { kind: "account", owner: "acme" });
  assert.deepEqual(parseGitHubApiPath("/graphql").target, { kind: "graphql" });
  assert.deepEqual(parseGitHubApiPath("/search/issues?q=repo:acme/web+is:open").target, { kind: "other" });
  assert.deepEqual(parseGitHubApiPath("/installation/repositories").target, { kind: "other" });
  // A branch with a slash, percent-encoded, stays one segment.
  const branch = parseGitHubApiPath("/repos/acme/web/branches/feature%2Fx");
  assert.deepEqual(branch.target.rest, ["branches", "feature/x"]);
  // Non-ASCII is percent-encoded for the request.
  assert.equal(
    parseGitHubApiPath("/repos/acme/web/contents/docs/café.md").path,
    "/repos/acme/web/contents/docs/caf%C3%A9.md"
  );
});

test("a path can't leave api.github.com or the endpoint it names", () => {
  assert.match(errorOf(() => parseGitHubApiPath("https://evil.example/repos/a/b")), /only calls https:\/\/api\.github\.com/);
  assert.match(errorOf(() => parseGitHubApiPath("https://token@api.github.com/repos/a/b")), /only calls/);
  assert.match(errorOf(() => parseGitHubApiPath("http://api.github.com/repos/a/b")), /only calls/);
  assert.match(errorOf(() => parseGitHubApiPath("//evil.example/x")), /empty segment/);
  for (const path of [
    "/repos/acme/web/../../user",
    "/repos/acme/web/%2e%2e/%2e%2e/user",
    "/repos/acme/web/%2E%2E%2F..%2Fuser",
    "/repos/acme/web/./issues",
  ]) {
    assert.match(errorOf(() => parseGitHubApiPath(path)), /\. or \.\. segments/, path);
  }
  assert.match(errorOf(() => parseGitHubApiPath("/repos/acme/web/issues#x")), /no spaces, backslashes or #/);
  assert.match(errorOf(() => parseGitHubApiPath("/repos/acme/web\\issues")), /backslashes/);
  assert.match(errorOf(() => parseGitHubApiPath("/repos/acme web/x")), /no spaces/);
  assert.match(errorOf(() => parseGitHubApiPath("/repos/acme")), /names the owner and the repository/);
  assert.match(errorOf(() => parseGitHubApiPath("/repos/-acme/web")), /isn't a GitHub repository name/);
  assert.match(errorOf(() => parseGitHubApiPath("/")), /Name an endpoint/);
});

test("calls that act as the app itself or revoke the shared token are refused", () => {
  assert.match(refusedCall(parseGitHubApiPath("/app/installations")), /private key/);
  assert.match(refusedCall(parseGitHubApiPath("/app-manifests/x/conversions")), /private key/);
  assert.match(refusedCall(parseGitHubApiPath("/installation/token")), /revoke/);
  assert.match(refusedCall(parseGitHubApiPath("/repos/acme/web/installation")), /app's own key/);
  assert.equal(refusedCall(parseGitHubApiPath("/installation/repositories")), null);
  assert.equal(refusedCall(parseGitHubApiPath("/repos/acme/web/issues")), null);
});

test("a person's own token serves one repository, within the workspace's limits", () => {
  const refused = (method, path, options = {}) =>
    refusedTokenCall(method, parseGitHubApiPath(path), { admin: true, readOnly: false, ...options });

  // GitHub can't narrow the token, so nothing but a repository's own paths.
  for (const path of ["/user", "/user/repos", "/graphql", "/search/code?q=x", "/orgs/acme/members", "/gists", "/repositories/1"]) {
    assert.match(refused("GET", path), /only calls paths under \/repos/, path);
  }
  assert.equal(refused("GET", "/repos/acme/web/issues"), null);
  assert.equal(refused("PATCH", "/repos/acme/web", { private: true }), null);

  // Read-only in the workspace: reads only, for admins too.
  assert.equal(refused("GET", "/repos/acme/web/issues", { readOnly: true }), null);
  for (const [method, path] of [
    ["POST", "/repos/acme/web/issues"],
    ["PUT", "/repos/acme/web/pulls/3/merge"],
    ["DELETE", "/repos/acme/web/git/refs/heads/x"],
  ]) {
    assert.match(refused(method, path, { readOnly: true }), /read-only in this workspace/, path);
  }

  // Another repository made from this one could be a public copy of it.
  assert.match(refused("POST", "/repos/acme/web/generate"), /makes another repository/);
  assert.match(refused("POST", "/repos/acme/web/forks"), /makes another repository/);

  // A member writes content and conversations, never settings.
  const member = { admin: false };
  for (const [method, path] of [
    ["GET", "/repos/acme/web/branches/main/protection"],
    ["POST", "/repos/acme/web/issues/3/comments"],
    ["POST", "/repos/acme/web/pulls"],
    ["PUT", "/repos/acme/web/contents/README.md"],
    ["POST", "/repos/acme/web/actions/runs/9/rerun"],
  ]) {
    assert.equal(refused(method, path, member), null, path);
  }
  for (const [method, path] of [
    ["PATCH", "/repos/acme/web"],
    ["DELETE", "/repos/acme/web"],
    ["POST", "/repos/acme/web/transfer"],
    ["PUT", "/repos/acme/web/collaborators/mallory"],
    ["PUT", "/repos/acme/web/branches/main/protection"],
    ["POST", "/repos/acme/web/hooks"],
    ["PUT", "/repos/acme/web/actions/permissions"],
    ["PUT", "/repos/acme/web/actions/secrets/TOKEN"],
    ["PUT", "/repos/acme/web/topics"],
  ]) {
    assert.match(refused(method, path, member), /only for workspace admins/, path);
  }
});

// ---------------------------------------------------------------------------
// What needs the user's confirmation

test("destructive calls need confirming; reads and ordinary writes don't", () => {
  const reason = (method, path, body) => destructiveReason(method, parseGitHubApiPath(path), body);

  // Reads, whatever they read.
  assert.equal(reason("GET", "/repos/acme/web/actions/secrets"), null);
  assert.equal(reason("GET", "/orgs/acme/members"), null);
  // Ordinary repository writes.
  assert.equal(reason("POST", "/repos/acme/web/issues", { title: "Bug" }), null);
  assert.equal(reason("PATCH", "/repos/acme/web/issues/3", { state: "closed" }), null);
  assert.equal(reason("POST", "/repos/acme/web/issues/3/comments", { body: "Thanks" }), null);
  assert.equal(reason("POST", "/repos/acme/web/pulls", { head: "x", base: "main", title: "x" }), null);
  assert.equal(reason("POST", "/repos/acme/web/pulls/3/reviews", { event: "APPROVE" }), null);
  assert.equal(reason("POST", "/repos/acme/web/git/refs", { ref: "refs/heads/x", sha: "abc" }), null);
  assert.equal(reason("PUT", "/repos/acme/web/contents/README.md", { message: "m", content: "eA==" }), null);
  assert.equal(reason("POST", "/repos/acme/web/actions/runs/9/rerun"), null);
  assert.equal(reason("POST", "/graphql", { query: "query { viewer { login } }" }), null);
  assert.equal(reason("POST", "/markdown", { text: "# x" }), null);

  // Destructive or access-changing.
  assert.match(reason("DELETE", "/repos/acme/web/git/refs/heads/old"), /deletes/);
  assert.match(reason("DELETE", "/repos/acme/web/issues/comments/5"), /deletes/);
  assert.match(reason("PUT", "/repos/acme/web/pulls/3/merge", { merge_method: "squash" }), /merges a pull request/);
  assert.match(reason("POST", "/repos/acme/web/merges", { base: "main", head: "x" }), /merges one branch/);
  assert.match(reason("PATCH", "/repos/acme/web/git/refs/heads/main", { sha: "abc" }), /moves a branch/);
  assert.match(reason("PATCH", "/repos/acme/web/git/refs/heads/main", { sha: "abc", force: true }), /force-moves/);
  assert.match(reason("POST", "/repos/acme/web/branches/main/rename", { new_name: "trunk" }), /renames a branch/);
  assert.match(reason("PATCH", "/repos/acme/web", { private: false }), /repository's own settings/);
  assert.match(reason("POST", "/repos/acme/web/transfer", { new_owner: "x" }), /transfers/);
  assert.match(reason("PUT", "/repos/acme/web/branches/main/protection", {}), /protection/);
  assert.match(reason("POST", "/repos/acme/web/rulesets", {}), /protection/);
  assert.match(reason("PUT", "/repos/acme/web/actions/secrets/TOKEN", {}), /secret/);
  assert.match(reason("PUT", "/repos/acme/web/environments/prod/secrets/TOKEN", {}), /secret/);
  assert.match(reason("PUT", "/repos/acme/web/collaborators/mallory", {}), /who can access/);
  assert.match(reason("POST", "/repos/acme/web/keys", { key: "ssh-ed25519 x" }), /who can access/);
  assert.match(reason("POST", "/repos/acme/web/hooks", {}), /webhooks/);
  assert.match(reason("PUT", "/repos/acme/web/environments/prod", {}), /environment/);
  assert.match(reason("PUT", "/repos/acme/web/actions/permissions", {}), /Actions permissions/);
  assert.match(reason("POST", "/repos/acme/web/actions/runners/registration-token"), /runners/);
  assert.match(reason("POST", "/orgs/acme/repos", { name: "x" }), /outside a single repository/);
  assert.match(reason("PUT", "/orgs/acme/memberships/mallory", {}), /outside a single repository/);
  assert.match(
    reason("POST", "/graphql", { query: "mutation { deleteRef(input: {refId: \"x\"}) { clientMutationId } }" }),
    /GraphQL mutation/
  );
  assert.match(reason("POST", "/graphql", { query: "# a comment\nMutation Close { x }" }), /GraphQL mutation/);
});

test("a user confirms a code by replying with it and nothing else", () => {
  assert.deepEqual(confirmedCodes("confirm K7Q2XM"), ["K7Q2XM"]);
  assert.deepEqual(confirmedCodes("  Confirm k7q2xm. "), ["K7Q2XM"]);
  assert.deepEqual(confirmedCodes("confirm K7Q2XM\nconfirm ABCDEF"), ["K7Q2XM", "ABCDEF"]);
  assert.equal(confirmedCodes("don't confirm K7Q2XM"), null);
  assert.equal(confirmedCodes("yes"), null);
  assert.equal(confirmedCodes("confirm"), null);
  assert.equal(confirmedCodes("confirm K7Q2XM but not the other one"), null);
  // 0, O, 1 and I are never in a code.
  assert.equal(confirmedCodes("confirm K7Q2X0"), null);
  assert.equal(confirmedCodes(`confirm K7Q2XM ${"x".repeat(1_000)}`), null);

  for (let i = 0; i < 50; i++) {
    const code = newConfirmationCode();
    assert.match(code, /^[A-HJ-NP-Z2-9]{6}$/);
    assert.deepEqual(confirmedCodes(`confirm ${code}`), [code]);
  }
  assert.equal(normalizeConfirmationCode(" k7q-2xm "), "K7Q2XM");
});

test("a confirmation is for one exact request", () => {
  const base = {
    workspaceId: "w",
    credentialId: "c",
    method: "PUT",
    path: "/repos/acme/web/pulls/3/merge",
    body: { merge_method: "squash", commit_title: "x" },
  };
  const fingerprint = requestFingerprint(base);
  assert.match(fingerprint, /^[0-9a-f]{64}$/);
  // Key order doesn't matter; anything else does.
  assert.equal(requestFingerprint({ ...base, body: { commit_title: "x", merge_method: "squash" } }), fingerprint);
  assert.notEqual(requestFingerprint({ ...base, body: { merge_method: "merge", commit_title: "x" } }), fingerprint);
  assert.notEqual(requestFingerprint({ ...base, path: "/repos/acme/web/pulls/4/merge" }), fingerprint);
  assert.notEqual(requestFingerprint({ ...base, credentialId: "d" }), fingerprint);
  assert.notEqual(requestFingerprint({ ...base, workspaceId: "v" }), fingerprint);
  assert.equal(canonicalJson({ b: [2, { d: 1, c: null }], a: "x" }), '{"a":"x","b":[2,{"c":null,"d":1}]}');
});

// ---------------------------------------------------------------------------
// Permissions

test("a director's token carries what the installation granted, narrowed by role and workflow setting", () => {
  const granted = {
    metadata: "read",
    contents: "write",
    workflows: "write",
    issues: "write",
    administration: "write",
    members: "read",
    organization_administration: "read",
  };
  assert.deepEqual(
    directorPermissions(granted, { workflows: true, organization: true, admin: true }),
    granted
  );
  assert.deepEqual(
    directorPermissions(granted, { workflows: false, organization: true, admin: true }),
    {
      metadata: "read",
      contents: "write",
      issues: "write",
      administration: "write",
      members: "read",
      organization_administration: "read",
    }
  );
  // A plain member's token keeps the workspace's repositories only, without
  // organization permissions or the repository-settings administration one.
  assert.deepEqual(directorPermissions(granted, { workflows: false, organization: false, admin: false }), {
    metadata: "read",
    contents: "write",
    issues: "write",
  });
});

test("accept takes GitHub's media types only", () => {
  assert.equal(acceptHeader(undefined), "application/vnd.github+json");
  assert.equal(acceptHeader("application/vnd.github.diff"), "application/vnd.github.diff");
  assert.equal(acceptHeader("application/vnd.github.raw+json"), "application/vnd.github.raw+json");
  assert.equal(acceptHeader("application/json"), "application/json");
  assert.throws(() => acceptHeader("text/html"), GitHubApiError);
  assert.throws(() => acceptHeader("application/vnd.github+json\r\nX-Evil: 1"), GitHubApiError);
});

// ---------------------------------------------------------------------------
// The request

test("a call sends the token to api.github.com only, with GitHub's headers and the JSON body", async () => {
  const { fetch, calls } = fakeFetch(() => [
    201,
    { number: 7 },
    { Link: '<https://api.github.com/x?page=2>; rel="next"', "X-RateLimit-Remaining": "42" },
  ]);
  const response = await callGitHubApi(
    "ghs_secret",
    { method: "POST", path: "/repos/acme/web/issues", body: { title: "Bug" } },
    { fetch }
  );
  assert.deepEqual(response, {
    status: 201,
    ok: true,
    link: '<https://api.github.com/x?page=2>; rel="next"',
    rateLimitRemaining: 42,
    body: { number: 7 },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.href, "https://api.github.com/repos/acme/web/issues");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.redirect, "manual");
  assert.equal(calls[0].init.headers.Authorization, "Bearer ghs_secret");
  assert.equal(calls[0].init.headers.Accept, "application/vnd.github+json");
  assert.equal(calls[0].init.headers["X-GitHub-Api-Version"], "2022-11-28");
  assert.deepEqual(calls[0].body, { title: "Bug" });
  assert.ok(!JSON.stringify(response).includes("ghs_secret"));
});

test("GitHub's errors and empty answers come back as responses", async () => {
  const notFound = fakeFetch(() => [404, { message: "Not Found" }]);
  assert.deepEqual(await callGitHubApi("t", { method: "GET", path: "/repos/acme/nope" }, { fetch: notFound.fetch }), {
    status: 404,
    ok: false,
    body: { message: "Not Found" },
  });
  const empty = fakeFetch(() => new Response(null, { status: 204 }));
  assert.deepEqual(
    await callGitHubApi("t", { method: "DELETE", path: "/repos/acme/web/git/refs/heads/x" }, { fetch: empty.fetch }),
    { status: 204, ok: true, body: null }
  );
  // A GET sends no body even when given one.
  const get = fakeFetch(() => [200, []]);
  await callGitHubApi("t", { method: "GET", path: "/repos/acme/web/issues", body: { a: 1 } }, { fetch: get.fetch });
  assert.equal(get.calls[0].init.body, undefined);
});

test("a diff is text; a binary answer isn't read", async () => {
  const diff = fakeFetch(
    () => new Response("diff --git a/x b/x\n+1\n", { status: 200, headers: { "Content-Type": "application/vnd.github.diff; charset=utf-8" } })
  );
  const text = await callGitHubApi(
    "t",
    { method: "GET", path: "/repos/acme/web/pulls/3", accept: "application/vnd.github.diff" },
    { fetch: diff.fetch }
  );
  assert.equal(text.body, "diff --git a/x b/x\n+1\n");
  assert.equal(text.contentType, "application/vnd.github.diff");
  assert.equal(diff.calls[0].init.headers.Accept, "application/vnd.github.diff");

  const zip = fakeFetch(
    () => new Response(new Uint8Array([80, 75, 3, 4]), { status: 200, headers: { "Content-Type": "application/zip", "Content-Length": "4" } })
  );
  const binary = await callGitHubApi("t", { method: "GET", path: "/repos/acme/web/zipball/main" }, { fetch: zip.fetch });
  assert.equal(binary.body, null);
  assert.match(binary.note, /Binary content \(application\/zip, 4 bytes\)/);
});

test("a renamed repository's redirect is followed on api.github.com with the token", async () => {
  const { fetch, calls } = fakeFetch((call) =>
    call.url.pathname === "/repos/acme/old/issues"
      ? new Response(null, { status: 301, headers: { Location: "https://api.github.com/repositories/42/issues" } })
      : [200, [{ number: 1 }]]
  );
  const response = await callGitHubApi("ghs_t", { method: "GET", path: "/repos/acme/old/issues" }, { fetch });
  assert.deepEqual(response.body, [{ number: 1 }]);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url.href, "https://api.github.com/repositories/42/issues");
  assert.equal(calls[1].init.headers.Authorization, "Bearer ghs_t");
});

test("a job log is fetched from storage without the token, and its end returned", async () => {
  const log = `${"early line\n".repeat(10_000)}the failing step\n`;
  const { fetch, calls } = fakeFetch((call) =>
    call.url.host === "api.github.com"
      ? new Response(null, { status: 302, headers: { Location: "https://results.blob.example/logs/123?sig=x" } })
      : new Response(log, { status: 200, headers: { "Content-Type": "text/plain" } })
  );
  const response = await callGitHubApi("ghs_t", { method: "GET", path: "/repos/acme/web/actions/jobs/123/logs" }, { fetch });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url.host, "results.blob.example");
  assert.equal(calls[1].init.headers.Authorization, undefined, "the token stays behind");
  assert.equal(response.status, 302);
  assert.equal(response.body.length, LOG_TAIL_CHARS);
  assert.ok(response.body.endsWith("the failing step\n"));
  assert.match(response.note, /left out: this is the end/);
});

test("a write isn't sent on to another server", async () => {
  const { fetch, calls } = fakeFetch(
    () => new Response(null, { status: 307, headers: { Location: "https://elsewhere.example/x" } })
  );
  const response = await callGitHubApi("ghs_t", { method: "POST", path: "/repos/acme/web/issues", body: {} }, { fetch });
  assert.equal(calls.length, 1);
  assert.equal(response.ok, false);
  assert.equal(response.location, "(another server)");
});

test("network problems and oversized bodies are errors, without the token", async () => {
  const failing = async () => {
    throw new TypeError("fetch failed");
  };
  await assert.rejects(
    callGitHubApi("ghs_secret", { method: "GET", path: "/rate_limit" }, { fetch: failing }),
    (err) => err instanceof GitHubApiError && err.status === 502 && !err.message.includes("ghs_secret")
  );
  await assert.rejects(
    callGitHubApi(
      "t",
      { method: "PUT", path: "/repos/acme/web/contents/x", body: { content: "x".repeat(1_000_001) } },
      { fetch: failing }
    ),
    /over 1,000,000 characters/
  );
});
