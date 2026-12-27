// Git storage and runner API tests. The pure checks always run; the API part
// runs against a local app (`APEX_TEST_URL`) with its migrations applied.
import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";

import { isBranchName, MAX_BRANCH_NAME_CHARS } from "@apex/protocol/git";

import {
  parseGitAccessRequest,
  parseGitStateReport,
} from "../src/server/runner-protocol.ts";
import { decryptSecret, encryptSecret, SecretError } from "../src/server/secrets.ts";
import {
  advertisedHead,
  canListRepositories,
  HostApiError,
  listBranches,
  listHostRepositories,
  readDefaultBranch,
} from "../src/server/git-hosts.ts";

const { baseUrl } = await startTestServer();

const gitHubRepo = (name, extra = {}) => ({
  full_name: `acme/${name}`,
  html_url: `https://github.com/acme/${name}`,
  description: null,
  private: false,
  archived: false,
  pushed_at: "2026-11-01T00:00:00Z",
  permissions: { push: true },
  ...extra,
});

/** A fake `fetch` that answers GitHub's `/user/repos` pages and records the requests. */
function fakeGitHub(pages, { link = () => null } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: new URL(url), init });
    const page = Number(new URL(url).searchParams.get("page"));
    const headers = new Headers({ "Content-Type": "application/json" });
    const next = link(page);
    if (next) headers.set("Link", next);
    return new Response(JSON.stringify(pages[page - 1] ?? []), { status: 200, headers });
  };
  return { fetch, calls };
}

test("GitHub listing pages through /user/repos and only talks to api.github.com", async () => {
  const first = Array.from({ length: 100 }, (_, i) => gitHubRepo(`r${i}`));
  const second = [
    gitHubRepo("web", { description: "The web app", private: true }),
    gitHubRepo("old", { archived: true, permissions: { push: false } }),
    gitHubRepo("r0"), // shifted onto the next page while we read: kept once
    gitHubRepo("elsewhere", { html_url: "https://evil.example/acme/elsewhere" }),
    { nope: true },
  ];
  const { fetch, calls } = fakeGitHub([first, second]);
  const list = await listHostRepositories("github.com", "ghp_secret", { fetch });

  assert.equal(list.truncated, false);
  assert.equal(list.repositories.length, 102);
  assert.equal(calls.length, 2);
  for (const [i, { url, init }] of calls.entries()) {
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(url.pathname, "/user/repos");
    assert.equal(url.searchParams.get("page"), String(i + 1));
    assert.equal(url.searchParams.get("per_page"), "100");
    assert.equal(url.searchParams.get("sort"), "pushed");
    assert.equal(init.headers.Authorization, "Bearer ghp_secret");
  }
  assert.deepEqual(list.repositories.find((r) => r.fullName === "acme/web"), {
    fullName: "acme/web",
    url: "https://github.com/acme/web",
    description: "The web app",
    private: true,
    archived: false,
    readOnly: false,
    pushedAt: "2026-11-01T00:00:00Z",
  });
  const old = list.repositories.find((r) => r.fullName === "acme/old");
  assert.equal(old.archived, true);
  assert.equal(old.readOnly, true);
  assert.equal(old.description, "");
  assert.ok(!list.repositories.some((r) => r.fullName === "acme/elsewhere"));
});

test("GitHub listing stops after 1,000 repositories and says so", async () => {
  const pages = Array.from({ length: 11 }, (_, p) =>
    Array.from({ length: 100 }, (_, i) => gitHubRepo(`p${p}-${i}`))
  );
  const { fetch, calls } = fakeGitHub(pages, {
    link: (page) => `<https://api.github.com/user/repos?page=${page + 1}>; rel="next"`,
  });
  const list = await listHostRepositories("github.com", "ghp_secret", { fetch });
  assert.equal(calls.length, 10);
  assert.equal(list.repositories.length, 1000);
  assert.equal(list.truncated, true);
});

test("GitHub listing errors are user-facing and never carry the token", async () => {
  const answer = (status, body, headers = {}) => async () =>
    new Response(JSON.stringify(body), { status, headers });
  const cases = [
    [answer(401, { message: "Bad credentials" }), 422, /rejected the token/],
    [
      answer(403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0" }),
      429,
      /rate limit/,
    ],
    [answer(403, { message: "Resource not accessible by personal access token" }), 422, /not accessible/],
    [answer(503, {}), 502, /trouble/],
    [async () => { throw new TypeError("fetch failed"); }, 502, /Couldn't reach GitHub/],
  ];
  for (const [fetch, status, message] of cases) {
    await assert.rejects(listHostRepositories("github.com", "ghp_secret", { fetch }), (err) => {
      assert.ok(err instanceof HostApiError);
      assert.equal(err.status, status);
      assert.match(err.message, message);
      assert.ok(!err.message.includes("ghp_secret"));
      return true;
    });
  }

  assert.equal(canListRepositories("github.com"), true);
  assert.equal(canListRepositories("gitlab.com"), false);
  await assert.rejects(
    listHostRepositories("gitlab.com", "glpat", { fetch: () => assert.fail("no request") }),
    (err) => err instanceof HostApiError && err.status === 400
  );
});

/** A pkt-line: four hex digits of length (including themselves), then the data. */
const pkt = (line) => `${(Buffer.byteLength(line) + 4).toString(16).padStart(4, "0")}${line}`;
const OID = "a".repeat(40);
const advertisement = (capabilities, refs = []) =>
  pkt("# service=git-upload-pack\n") +
  "0000" +
  pkt(`${OID} HEAD\0${capabilities}\n`) +
  refs.map((ref) => pkt(`${OID} ${ref}\n`)).join("") +
  "0000";

/** A fake `fetch` that answers from `routes` (by `origin + pathname`) and records the requests. */
function fakeHosts(routes) {
  const calls = [];
  const fetch = async (url, init) => {
    const target = new URL(url);
    calls.push({ url: target, init });
    const route = routes[`${target.origin}${target.pathname}`];
    if (!route) return new Response("no route", { status: 599 });
    return route(target, init);
  };
  return { fetch, calls };
}

const gitAdvertisement = (body, chunk = Infinity) => () => {
  const bytes = Buffer.from(body);
  const stream = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunk) {
        controller.enqueue(new Uint8Array(bytes.subarray(i, Math.min(i + chunk, bytes.length))));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "application/x-git-upload-pack-advertisement" },
  });
};

const json = (status, body, headers = {}) => () =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

const redirect = (location, status = 301) => () =>
  new Response(null, { status, headers: { Location: location } });

test("ref advertisements name the default branch from HEAD's symref", () => {
  const full = advertisement("multi_ack symref=HEAD:refs/heads/trunk agent=git/2.47.0", ["refs/heads/trunk"]);
  assert.equal(advertisedHead(Buffer.from(full)), "trunk");
  assert.equal(advertisedHead(Buffer.from(advertisement("symref=HEAD:refs/heads/feature/x"))), "feature/x");
  // Not enough bytes yet for the first ref line.
  assert.equal(advertisedHead(Buffer.from(full.slice(0, 40))), undefined);
  assert.equal(advertisedHead(Buffer.alloc(0)), undefined);
  // A detached HEAD, or a host too old to send symref.
  assert.equal(advertisedHead(Buffer.from(advertisement("multi_ack agent=git/1.8"))), null);
  // An empty repository from an old host: no refs at all.
  assert.equal(advertisedHead(Buffer.from(pkt("# service=git-upload-pack\n") + "0000" + "0000")), undefined);
  assert.throws(() => advertisedHead(Buffer.from("<!doctype html><html>")), HostApiError);
  assert.throws(
    () => advertisedHead(Buffer.from(pkt("# service=git-upload-pack\n") + "0000" + pkt("ERR access denied\n"))),
    /The host refused: access denied/
  );
});

test("default branch on github.com comes from the REST API, with the token as Bearer", async () => {
  const { fetch, calls } = fakeHosts({
    "https://api.github.com/repos/acme/web": json(200, { default_branch: "develop" }),
  });
  const branch = await readDefaultBranch(
    "https://github.com/acme/web.git",
    { username: "x-access-token", token: "ghs_secret" },
    { fetch }
  );
  assert.equal(branch, "develop");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.headers.Authorization, "Bearer ghs_secret");
  assert.equal(calls[0].init.redirect, "manual");

  // A public repository: no token, no Authorization header.
  const anonymous = fakeHosts({
    "https://api.github.com/repos/acme/web": json(200, { default_branch: "main" }),
  });
  assert.equal(await readDefaultBranch("https://github.com/acme/web", null, { fetch: anonymous.fetch }), "main");
  assert.equal(anonymous.calls[0].init.headers.Authorization, undefined);
});

test("GitHub renames are followed within api.github.com only", async () => {
  const renamed = fakeHosts({
    "https://api.github.com/repos/acme/old": redirect("https://api.github.com/repositories/42"),
    "https://api.github.com/repositories/42": json(200, { default_branch: "main" }),
  });
  const branch = await readDefaultBranch(
    "https://github.com/acme/old",
    { username: "x-access-token", token: "ghp_secret" },
    { fetch: renamed.fetch }
  );
  assert.equal(branch, "main");
  assert.equal(renamed.calls.length, 2);

  const elsewhere = fakeHosts({
    "https://api.github.com/repos/acme/web": redirect("https://evil.example/steal"),
  });
  await assert.rejects(
    readDefaultBranch(
      "https://github.com/acme/web",
      { username: "x-access-token", token: "ghp_secret" },
      { fetch: elsewhere.fetch }
    ),
    HostApiError
  );
  assert.ok(elsewhere.calls.every(({ url }) => url.origin === "https://api.github.com"));
});

test("GitHub default-branch errors are user-facing", async () => {
  const auth = { username: "x-access-token", token: "ghp_secret" };
  const cases = [
    ["https://github.com/acme/web", auth, json(404, { message: "Not Found" }), 422, /token can't see it/],
    ["https://github.com/acme/web", null, json(404, { message: "Not Found" }), 422, /private and needs an access token/],
    ["https://github.com/acme/web", auth, json(401, { message: "Bad credentials" }), 422, /rejected the token/],
    [
      "https://github.com/acme/web",
      auth,
      json(403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0" }),
      429,
      /rate limit/,
    ],
    ["https://github.com/acme/web", auth, json(200, {}), 502, /doesn't understand/],
  ];
  for (const [url, credential, route, status, message] of cases) {
    const { fetch } = fakeHosts({ "https://api.github.com/repos/acme/web": route });
    await assert.rejects(readDefaultBranch(url, credential, { fetch }), (err) => {
      assert.ok(err instanceof HostApiError);
      assert.equal(err.status, status);
      assert.match(err.message, message);
      assert.ok(!err.message.includes("ghp_secret"));
      return true;
    });
  }
  for (const url of ["https://github.com/acme", "https://github.com/acme/web/tree/main", "https://github.com/acme/.."]) {
    await assert.rejects(
      readDefaultBranch(url, null, { fetch: () => assert.fail("no request") }),
      (err) => err instanceof HostApiError && err.status === 400
    );
  }
});

test("an anonymous GitHub rate limit falls back to git's own endpoint", async () => {
  const { fetch, calls } = fakeHosts({
    "https://api.github.com/repos/acme/web": json(
      403,
      { message: "API rate limit exceeded for 1.2.3.4." },
      { "x-ratelimit-remaining": "0" }
    ),
    "https://github.com/acme/web/info/refs": gitAdvertisement(advertisement("symref=HEAD:refs/heads/main")),
  });
  assert.equal(await readDefaultBranch("https://github.com/acme/web", null, { fetch }), "main");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url.searchParams.get("service"), "git-upload-pack");
});

test("default branch on other hosts comes from git's smart HTTP advertisement", async () => {
  const { fetch, calls } = fakeHosts({
    "https://gitlab.example/acme/web.git/info/refs": gitAdvertisement(
      advertisement("side-band-64k symref=HEAD:refs/heads/master agent=git/2.45", ["refs/heads/master"]),
      7
    ),
  });
  const branch = await readDefaultBranch(
    "https://gitlab.example/acme/web.git",
    { username: "oauth2", token: "glpat-secret" },
    { fetch }
  );
  assert.equal(branch, "master");
  const [{ url, init }] = calls;
  assert.equal(url.searchParams.get("service"), "git-upload-pack");
  assert.match(init.headers["User-Agent"], /^git\//);
  assert.equal(
    init.headers.Authorization,
    `Basic ${Buffer.from("oauth2:glpat-secret").toString("base64")}`
  );
});

test("smart HTTP follows redirects, keeping the token on the repository's origin", async () => {
  const { fetch, calls } = fakeHosts({
    // GitLab-style: add `.git`, then a move to another host.
    "https://git.example/acme/web/info/refs": redirect(
      "https://git.example/acme/web.git/info/refs?service=git-upload-pack"
    ),
    "https://git.example/acme/web.git/info/refs": redirect("https://mirror.example/acme/web.git/info/refs", 302),
    "https://mirror.example/acme/web.git/info/refs": gitAdvertisement(advertisement("symref=HEAD:refs/heads/main")),
  });
  const branch = await readDefaultBranch(
    "https://git.example/acme/web",
    { username: "git", token: "secret" },
    { fetch }
  );
  assert.equal(branch, "main");
  assert.equal(calls.length, 3);
  assert.ok(calls[0].init.headers.Authorization);
  assert.ok(calls[1].init.headers.Authorization);
  assert.equal(calls[2].init.headers.Authorization, undefined);
  assert.equal(calls[2].url.searchParams.get("service"), "git-upload-pack");

  const downgrade = fakeHosts({
    "https://git.example/acme/web/info/refs": redirect("http://git.example/acme/web/info/refs"),
  });
  await assert.rejects(
    readDefaultBranch("https://git.example/acme/web", null, { fetch: downgrade.fetch }),
    /won't follow/
  );
});

test("smart HTTP errors are user-facing", async () => {
  const auth = { username: "git", token: "secret" };
  const html = () => new Response("<!doctype html>", { status: 200, headers: { "Content-Type": "text/html" } });
  const cases = [
    [auth, () => new Response("", { status: 401 }), 422, /^Authentication failed/],
    [null, () => new Response("", { status: 401 }), 422, /private and needs an access token/],
    [auth, () => new Response("", { status: 404 }), 422, /token can't see it/],
    [auth, () => new Response("", { status: 503 }), 502, /having trouble/],
    [null, html, 422, /isn't a git repository/],
    [null, gitAdvertisement(pkt("# service=git-upload-pack\n") + "0000" + "0000"), 422, /no default branch/],
    [null, async () => { throw new TypeError("fetch failed"); }, 502, /Couldn't reach git\.example/],
  ];
  for (const [credential, route, status, message] of cases) {
    const { fetch } = fakeHosts({ "https://git.example/acme/web/info/refs": route });
    await assert.rejects(readDefaultBranch("https://git.example/acme/web", credential, { fetch }), (err) => {
      assert.ok(err instanceof HostApiError);
      assert.equal(err.status, status);
      assert.match(err.message, message);
      assert.ok(!err.message.includes("secret"));
      return true;
    });
  }

  // A repository with no branch yet says so, so a caller that sets one can go on.
  const { fetch } = fakeHosts({
    "https://git.example/acme/web/info/refs": gitAdvertisement(
      pkt("# service=git-upload-pack\n") + "0000" + "0000"
    ),
  });
  await assert.rejects(readDefaultBranch("https://git.example/acme/web", null, { fetch }), (err) => {
    assert.equal(err.code, "empty");
    return true;
  });
});

// Branches: `git ls-remote --heads` over HTTP (docs/branch-deploys.md §3).

const SHA_MAIN = "1".repeat(40);
const SHA_FEATURE = "2".repeat(40);
const SHA_OTHER = "3".repeat(40);

/** A host that speaks protocol v2: its capability advertisement for a client that asks. */
const v2Capabilities = () =>
  gitAdvertisement(
    pkt("# service=git-upload-pack\n") +
      "0000" +
      pkt("version 2\n") +
      pkt("agent=git/github-g1234\n") +
      pkt("ls-refs=unborn\n") +
      pkt("fetch=shallow wait-for-done filter\n") +
      pkt("object-format=sha1\n") +
      "0000"
  )();

/** An `ls-refs` answer. */
const lsRefsResult = (lines) => () =>
  new Response(lines.map((line) => pkt(`${line}\n`)).join("") + "0000", {
    status: 200,
    headers: { "Content-Type": "application/x-git-upload-pack-result" },
  });

test("branches come from ls-refs when the host speaks git protocol v2", async () => {
  let posted;
  const { fetch, calls } = fakeHosts({
    // A move first: the command goes where the advertisement came from.
    "https://git.example/acme/web/info/refs": redirect("https://git.example/acme/web.git/info/refs"),
    "https://git.example/acme/web.git/info/refs": () => v2Capabilities(),
    "https://git.example/acme/web.git/git-upload-pack": (_url, init) => {
      posted = Buffer.from(init.body).toString("utf8");
      return lsRefsResult([
        `${SHA_MAIN} refs/heads/main`,
        `${SHA_FEATURE} refs/heads/feature/login symref-target:refs/heads/x`,
        // Outside the prefix (a host that ignores it), malformed, or peeled: skipped.
        `${SHA_OTHER} refs/tags/v1.0`,
        `${SHA_OTHER} refs/heads/v1.0^{}`,
        `nope refs/heads/broken`,
      ])();
    },
  });
  const auth = { username: "x-access-token", token: "ghs_secret" };
  const branches = await listBranches("https://git.example/acme/web", auth, { fetch });
  assert.deepEqual(branches, [
    { name: "main", sha: SHA_MAIN },
    { name: "feature/login", sha: SHA_FEATURE },
  ]);

  assert.equal(calls.length, 3);
  for (const { init } of calls) {
    assert.equal(init.headers["Git-Protocol"], "version=2");
    assert.equal(init.headers.Authorization, `Basic ${Buffer.from("x-access-token:ghs_secret").toString("base64")}`);
  }
  const command = calls[2];
  assert.equal(command.init.method, "POST");
  assert.equal(command.url.search, "");
  assert.equal(command.init.headers["Content-Type"], "application/x-git-upload-pack-request");
  assert.equal(
    posted,
    pkt("command=ls-refs\n") + pkt("agent=git/apexagent\n") + "0001" + pkt("ref-prefix refs/heads/\n") + "0000"
  );

  // One branch: a narrower prefix, and only the exact name comes back.
  const one = fakeHosts({
    "https://git.example/acme/web/info/refs": () => v2Capabilities(),
    "https://git.example/acme/web/git-upload-pack": (_url, init) => {
      posted = Buffer.from(init.body).toString("utf8");
      return lsRefsResult([`${SHA_MAIN} refs/heads/main`, `${SHA_OTHER} refs/heads/main-old`])();
    },
  });
  assert.deepEqual(await listBranches("https://git.example/acme/web", null, { fetch: one.fetch, branch: "main" }), [
    { name: "main", sha: SHA_MAIN },
  ]);
  assert.match(posted, /ref-prefix refs\/heads\/main\n/);
  assert.equal(one.calls[0].init.headers.Authorization, undefined);
  const missing = fakeHosts({
    "https://git.example/acme/web/info/refs": () => v2Capabilities(),
    "https://git.example/acme/web/git-upload-pack": lsRefsResult([]),
  });
  assert.deepEqual(await listBranches("https://git.example/acme/web", null, { fetch: missing.fetch, branch: "gone" }), []);
});

test("branches come from the v0 advertisement when the host doesn't speak v2", async () => {
  const body =
    pkt("# service=git-upload-pack\n") +
    "0000" +
    pkt(`${SHA_MAIN} HEAD\0multi_ack symref=HEAD:refs/heads/main agent=git/2.30\n`) +
    pkt(`${SHA_MAIN} refs/heads/main\n`) +
    pkt(`${SHA_FEATURE} refs/heads/release/2.0\n`) +
    pkt(`${SHA_OTHER} refs/pull/7/head\n`) +
    pkt(`${SHA_OTHER} refs/tags/v1\n`) +
    pkt(`${SHA_FEATURE} refs/tags/v1^{}\n`) +
    "0000";
  const { fetch, calls } = fakeHosts({ "https://git.example/acme/web/info/refs": gitAdvertisement(body, 5) });
  assert.deepEqual(await listBranches("https://git.example/acme/web", null, { fetch }), [
    { name: "main", sha: SHA_MAIN },
    { name: "release/2.0", sha: SHA_FEATURE },
  ]);
  // No command: v0 lists everything in the first answer.
  assert.equal(calls.length, 1);
  const one = fakeHosts({ "https://git.example/acme/web/info/refs": gitAdvertisement(body) });
  assert.deepEqual(
    await listBranches("https://git.example/acme/web", null, { fetch: one.fetch, branch: "release/2.0" }),
    [{ name: "release/2.0", sha: SHA_FEATURE }]
  );

  // The first ref line can be a branch, with the capabilities after a NUL.
  const headless = fakeHosts({
    "https://git.example/acme/web/info/refs": gitAdvertisement(
      pkt("# service=git-upload-pack\n") + "0000" + pkt(`${SHA_MAIN} refs/heads/trunk\0multi_ack\n`) + "0000"
    ),
  });
  assert.deepEqual(await listBranches("https://git.example/acme/web", null, { fetch: headless.fetch }), [
    { name: "trunk", sha: SHA_MAIN },
  ]);

  // An empty repository advertises only its capabilities.
  const empty = fakeHosts({
    "https://git.example/acme/web/info/refs": gitAdvertisement(
      pkt("# service=git-upload-pack\n") + "0000" + pkt(`${"0".repeat(40)} capabilities^{}\0multi_ack\n`) + "0000"
    ),
  });
  assert.deepEqual(await listBranches("https://git.example/acme/web", null, { fetch: empty.fetch }), []);
});

test("branch listing errors are user-facing", async () => {
  const auth = { username: "git", token: "secret" };
  const cases = [
    [{ "https://git.example/acme/web/info/refs": () => new Response("", { status: 401 }) }, 422, /^Authentication failed/],
    [{ "https://git.example/acme/web/info/refs": () => new Response("", { status: 404 }) }, 422, /token can't see it/],
    [
      { "https://git.example/acme/web/info/refs": () => new Response("<html>", { headers: { "Content-Type": "text/html" } }) },
      422,
      /isn't a git repository/,
    ],
    [
      {
        "https://git.example/acme/web/info/refs": () => v2Capabilities(),
        "https://git.example/acme/web/git-upload-pack": () => new Response("", { status: 403 }),
      },
      422,
      /^Authentication failed/,
    ],
    [
      {
        "https://git.example/acme/web/info/refs": () => v2Capabilities(),
        "https://git.example/acme/web/git-upload-pack": lsRefsResult(["ERR upload-pack: not our ref"]),
      },
      422,
      /The host refused: upload-pack: not our ref/,
    ],
    [
      {
        "https://git.example/acme/web/info/refs": gitAdvertisement(
          pkt("# service=git-upload-pack\n") + "0000" + pkt("version 2\n") + pkt("fetch\n") + "0000"
        ),
      },
      502,
      /without ls-refs/,
    ],
    [
      { "https://git.example/acme/web/info/refs": gitAdvertisement(pkt("# service=git-upload-pack\n") + "00") },
      422,
      /isn't a git repository/,
    ],
  ];
  for (const [routes, status, message] of cases) {
    const { fetch } = fakeHosts(routes);
    await assert.rejects(listBranches("https://git.example/acme/web", auth, { fetch }), (err) => {
      assert.ok(err instanceof HostApiError, String(err));
      assert.equal(err.status, status);
      assert.match(err.message, message);
      assert.ok(!err.message.includes("secret"));
      return true;
    });
  }
});

test("secrets round-trip and are bound to their row", () => {
  const previous = process.env.APEX_SECRETS_KEY;
  process.env.APEX_SECRETS_KEY = Buffer.alloc(32, 7).toString("base64");
  try {
    const stored = encryptSecret("ghp_a_real_token", "git_credentials:one");
    assert.match(stored, /^v1:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]*$/);
    assert.ok(!stored.includes("ghp_a_real_token"));
    assert.equal(decryptSecret(stored, "git_credentials:one"), "ghp_a_real_token");
    assert.throws(
      () => decryptSecret(stored, "git_credentials:two"),
      (err) => err instanceof SecretError
    );
    const tampered = stored.slice(0, -2) + (stored.endsWith("AA") ? "BB" : "AA");
    assert.throws(() => decryptSecret(tampered, "git_credentials:one"), SecretError);
  } finally {
    if (previous === undefined) delete process.env.APEX_SECRETS_KEY;
    else process.env.APEX_SECRETS_KEY = previous;
  }
});

test("branch names follow git's own rules", () => {
  for (const name of ["main", "master", "release/2.0", "feature/@scope", "a./b", "@", "head", "x-"]) {
    assert.equal(isBranchName(name), true, name);
  }
  for (const name of [
    "",
    " ",
    " main",
    "main ",
    "bad branch",
    "-x",
    "/main",
    "main/",
    "main.",
    "a//b",
    "a/.b",
    "a.lock",
    "a/b.lock/c",
    "a..b",
    "a@{b",
    "HEAD",
    "a:b",
    "a?b",
    "a*b",
    "a[b",
    "a\\b",
    "a~b",
    "a^b",
    "a\nb",
    "a\u007fb",
    "x".repeat(MAX_BRANCH_NAME_CHARS + 1),
    null,
    42,
  ]) {
    assert.equal(isBranchName(name), false, String(name));
  }
  assert.equal(isBranchName("x".repeat(MAX_BRANCH_NAME_CHARS)), true);
});

test("runner git bodies are validated", () => {
  assert.deepEqual(parseGitAccessRequest({ repository: "web", access: "read" }), {
    repository: "web",
    access: "read",
  });
  for (const body of [
    null,
    {},
    { repository: "../web", access: "read" },
    { repository: "web", access: "admin" },
    { repository: "web", access: "write", extra: true },
  ]) {
    assert.equal(parseGitAccessRequest(body), null);
  }
  const report = {
    repositories: [
      { repository: "web", branch: "apex/1a2b3c4d", baseBranch: "main", pushedSha: null },
      { repository: "api", branch: "apex/1a2b3c4d", baseBranch: "main", pushedSha: "abc1234" },
    ],
  };
  assert.deepEqual(parseGitStateReport(report), report);
  for (const body of [
    null,
    {},
    { repositories: [{ repository: "web", branch: "bad branch", baseBranch: "main", pushedSha: null }] },
    { repositories: [{ repository: "web", branch: "ok", baseBranch: "main", pushedSha: "nope" }] },
  ]) {
    assert.equal(parseGitStateReport(body), null);
  }
});

test("git settings and runner access", { timeout: 120_000 }, async (t) => {
  const workspaceIds = [];
  const userIds = [];
  let authCookie;
  const token = `ghp_${randomUUID().replaceAll("-", "")}`;

  async function api(path, { workspace, method = "GET", body, headers = {}, status = 200, cookie = authCookie } = {}) {
    const response = await fetch(new URL(workspace ? `/api/workspaces/${workspace}${path}` : `/api${path}`, baseUrl), {
      method,
      headers: {
        "Content-Type": "application/json",
        Cookie: cookie,
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = response.status === 204 ? "" : await response.text();
    const data = text ? JSON.parse(text) : undefined;
    assert.equal(response.status, status, `${method} ${path}: ${text}`);
    return { data, response };
  }

  async function signUpForTests(name = "Integration test") {
    const response = await fetch(new URL("/api/auth/register", baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: `test-${randomUUID()}@example.com`,
        password: "test-password-123",
        name,
      }),
    });
    const text = await response.text();
    assert.equal(response.status, 201, text);
    const setCookie = response.headers.getSetCookie?.()[0] ?? response.headers.get("set-cookie");
    const cookie = setCookie.split(";")[0];
    const { user } = JSON.parse(text);
    userIds.push(user.id);
    return { cookie, userId: user.id };
  }

  async function createWorkspace(name, cookie = authCookie) {
    const { data } = await api("/workspaces", { method: "POST", body: { name }, status: 201, cookie });
    workspaceIds.push(data.workspace.id);
    return data.workspace;
  }

  /** A running run of a new session, and a way to call the runner routes with its token. */
  async function runOf(workspaceSlug, cookie = authCookie) {
    const { data: sessionRes } = await api("/sessions", {
      workspace: workspaceSlug,
      method: "POST",
      body: { title: "Git runner test" },
      status: 201,
      cookie,
    });
    const sessionId = sessionRes.session.id;
    const runId = `run-${randomUUID()}`;
    const runToken = `token-${randomUUID()}`;
    const assignment = {
      runId,
      sessionId,
      prompt: "",
      history: [],
      agent: { id: randomUUID(), name: "Manager", instructions: "", runtimes: [] },
      role: "manager",
      environment: "",
      tools: [],
    };
    await sql`
      insert into runs (id, session_id, status, token_hash, assignment, lease_expires_at, trigger)
      values (
        ${runId}, ${sessionId}, 'running',
        ${createHash("sha256").update(runToken).digest("hex")},
        ${sql.json(assignment)},
        now() + 300000,
        'user'
      )
    `;
    const post = async (path, body, expected = 200) => {
      const response = await fetch(new URL(`/api/runner/runs/${runId}${path}`, baseUrl), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runToken}`,
        },
        body: JSON.stringify(body),
      });
      const text = response.status === 204 ? "" : await response.text();
      assert.equal(response.status, expected, text);
      return { data: text ? JSON.parse(text) : undefined, response };
    };
    const fetchAssignment = async () =>
      (await api(`/runner/runs/${runId}`, { headers: { Authorization: `Bearer ${runToken}` } })).data.assignment;
    return { sessionId, runId, post, fetchAssignment };
  }

  const ada = await signUpForTests("Ada");
  const bob = await signUpForTests("Bob");
  authCookie = ada.cookie;

  try {
    const workspaceA = await createWorkspace(`Git test A ${randomUUID()}`);
    const workspaceB = await createWorkspace(`Git test B ${randomUUID()}`);
    const workspaceC = await createWorkspace(`Git test C ${randomUUID()}`, bob.cookie);
    // Rows are keyed by the id, URLs by the slug.
    const a = workspaceA.id;
    const aSlug = workspaceA.slug;
    const bSlug = workspaceB.slug;
    // Bob is a member of A, without git access of his own yet.
    await sql`insert into workspace_members (workspace_id, user_id, role) values (${a}, ${bob.userId}, 'member')`;

    await t.test("credential routes store tokens and never return them", async () => {
      const { data } = await api(`/account/git-credentials`, {
        method: "POST",
        body: { name: "GitHub (acme)", host: "GitHub.com", token },
        status: 201,
      });
      assert.equal(data.credential.name, "GitHub (acme)");
      assert.equal(data.credential.host, "github.com");
      assert.equal(data.credential.username, "x-access-token");
      assert.equal(data.credential.tokenHint, token.slice(-4));
      assert.equal(data.credential.readable, true);
      assert.equal(data.credential.canListRepositories, true);
      assert.equal(data.credential.repositories, 0);
      // No repository in Ada's workspaces yet: nothing to connect, nothing asked of the host.
      assert.equal(data.connected, 0);
      assert.ok(!JSON.stringify(data).includes(token));

      const list = await api(`/account/git-credentials`);
      assert.equal(list.data.credentials.length, 1);
      assert.ok(!JSON.stringify(list.data).includes(token));
      assert.equal(typeof list.data.developmentKey, "boolean");
      const credentialId = list.data.credentials[0].id;
      const [row] = await sql`select user_id, workspace_id from git_credentials where id = ${credentialId}`;
      assert.deepEqual({ ...row }, { user_id: ada.userId, workspace_id: null });

      const renamed = await api(`/account/git-credentials/${credentialId}`, {
        method: "PATCH",
        body: { name: "GitHub work" },
      });
      assert.equal(renamed.data.credential.name, "GitHub work");
      assert.ok(!JSON.stringify(renamed.data).includes(token));

      // Names are unique per person, whatever the case.
      await api(`/account/git-credentials`, {
        method: "POST",
        body: { name: "github WORK", host: "gitlab.com", token },
        status: 409,
      });

      // The old workspace routes are gone.
      const gone = await fetch(new URL(`/api/workspaces/${aSlug}/git-credentials`, baseUrl), {
        headers: { Cookie: authCookie },
      });
      assert.equal(gone.status, 404);

      // Another person can't see, change or use it, even in a workspace they share.
      const bobs = await api(`/account/git-credentials`, { cookie: bob.cookie });
      assert.equal(bobs.data.credentials.length, 0);
      await api(`/account/git-credentials/${credentialId}`, {
        method: "PATCH",
        body: { name: "Mine now" },
        status: 404,
        cookie: bob.cookie,
      });
      await api(`/account/git-credentials/${credentialId}`, { method: "DELETE", status: 404, cookie: bob.cookie });
      const otherRepo = await api(`/workspaces/${workspaceC.slug}/repositories`, {
        method: "POST",
        body: { url: "https://github.com/acme/web", credentialId },
        status: 404,
        cookie: bob.cookie,
      });
      assert.match(otherRepo.data.error, /isn't one of yours/);
    });

    await t.test("the commit author is the person's own", async () => {
      const { data: empty } = await api(`/account/git-author`);
      assert.deepEqual(empty, { name: "", email: "" });
      const { data: set } = await api(`/account/git-author`, {
        method: "PUT",
        body: { name: " Ada Lovelace ", email: "ada@example.com" },
      });
      assert.deepEqual(set, { name: "Ada Lovelace", email: "ada@example.com" });
      // Only one of them changes; the other stays.
      const { data: renamed } = await api(`/account/git-author`, { method: "PUT", body: { name: "Ada L." } });
      assert.deepEqual(renamed, { name: "Ada L.", email: "ada@example.com" });
      for (const body of [
        { name: "Ada <ada@example.com>" },
        { email: "not an email" },
        { email: "a@b@c" },
        { name: "x".repeat(101) },
        { color: "blue" },
      ]) {
        await api(`/account/git-author`, { method: "PUT", body, status: 400 });
      }
      const { data: bobs } = await api(`/account/git-author`, { cookie: bob.cookie });
      assert.deepEqual(bobs, { name: "", email: "" });
      // The workspace no longer has one.
      const { data: workspaces } = await api(`/workspaces`);
      const workspace = workspaces.workspaces.find((w) => w.slug === aSlug);
      assert.ok(workspace);
      assert.equal("gitAuthorName" in workspace, false);
      await api(`/account/git-author`, { method: "PUT", body: { name: "", email: "" } });
    });

    await t.test("repositories reject bad URLs and mismatched hosts before any network", async () => {
      for (const body of [
        { url: "git@github.com:acme/web.git" },
        { url: "ssh://git@github.com/acme/web.git" },
        { url: "https://user:pass@github.com/acme/web" },
        { url: "https://github.com" },
        { url: "https://github.com/acme/web", name: "!!" },
      ]) {
        await api(`/workspaces/${aSlug}/repositories`, { method: "POST", body, status: 400 });
      }
      const { data: list } = await api(`/account/git-credentials`);
      const credentialId = list.credentials[0].id;
      // The only token is for github.com; a gitlab.com URL must not use it.
      await api(`/workspaces/${aSlug}/repositories`, {
        method: "POST",
        body: { url: "https://gitlab.com/acme/web", credentialId },
        status: 400,
      });
      await api(`/workspaces/${aSlug}/repositories/${randomUUID()}`, {
        method: "PATCH",
        body: { description: "x" },
        status: 404,
      });
      // Members can't add one: admins do.
      await api(`/workspaces/${aSlug}/repositories`, {
        method: "POST",
        body: { url: "https://github.com/acme/web" },
        status: 403,
        cookie: bob.cookie,
      });
    });

    await t.test("a repository's default branch can be set by hand", async () => {
      // Rows are inserted directly: adding one over the API asks the host first.
      const id = randomUUID();
      await sql`
        insert into repositories (id, workspace_id, name, url, description, default_branch, public)
        values (${id}, ${workspaceB.id}, 'web', 'https://gitlab.com/acme/web', '', 'master', true)
      `;
      const { data } = await api(`/workspaces/${bSlug}/repositories/${id}`, {
        method: "PATCH",
        body: { defaultBranch: "develop" },
      });
      assert.equal(data.repository.defaultBranch, "develop");

      // A name git wouldn't check out, a branch next to a refresh, and a
      // credential (each member's own now) are 400.
      for (const body of [
        { defaultBranch: "bad branch" },
        { defaultBranch: "-x" },
        { defaultBranch: "a..b" },
        { defaultBranch: "" },
        { defaultBranch: "release/2.0", refresh: true },
        { credentialId: null },
      ]) {
        await api(`/workspaces/${bSlug}/repositories/${id}`, { method: "PATCH", body, status: 400 });
      }
      await api(`/workspaces/${bSlug}/repositories`, {
        method: "POST",
        body: { url: "https://gitlab.com/acme/other", defaultBranch: "bad branch" },
        status: 400,
      });
      const [row] = await sql`select default_branch from repositories where id = ${id}`;
      assert.equal(row.default_branch, "develop");
    });

    await t.test("a repository can delete merged branches, off by default", async () => {
      const id = randomUUID();
      await sql`
        insert into repositories (id, workspace_id, name, url, description, default_branch)
        values (${id}, ${workspaceB.id}, 'cleanup', 'https://gitlab.com/acme/cleanup', '', 'main')
      `;
      const { data: list } = await api(`/workspaces/${bSlug}/repositories`);
      const listed = list.repositories.find((r) => r.id === id);
      assert.equal(listed.deleteBranchAfterMerge, false);
      assert.equal(listed.readOnly, false);
      assert.equal(listed.public, false);
      assert.equal(listed.access, null);

      const { data: on } = await api(`/workspaces/${bSlug}/repositories/${id}`, {
        method: "PATCH",
        body: { deleteBranchAfterMerge: true },
      });
      assert.equal(on.repository.deleteBranchAfterMerge, true);

      const { data: off } = await api(`/workspaces/${bSlug}/repositories/${id}`, {
        method: "PATCH",
        body: { deleteBranchAfterMerge: false, description: "Cleanup." },
      });
      assert.equal(off.repository.deleteBranchAfterMerge, false);
      assert.equal(off.repository.description, "Cleanup.");
      await api(`/workspaces/${bSlug}/repositories/${id}`, {
        method: "PATCH",
        body: { deleteBranchAfterMerge: "yes" },
        status: 400,
      });

      // Read-only is a workspace setting an admin toggles, off by default.
      const { data: readOnly } = await api(`/workspaces/${bSlug}/repositories/${id}`, {
        method: "PATCH",
        body: { readOnly: true },
      });
      assert.equal(readOnly.repository.readOnly, true);
      const { data: writable } = await api(`/workspaces/${bSlug}/repositories/${id}`, {
        method: "PATCH",
        body: { readOnly: false },
      });
      assert.equal(writable.repository.readOnly, false);
      await api(`/workspaces/${bSlug}/repositories/${id}`, {
        method: "PATCH",
        body: { readOnly: "yes" },
        status: 400,
      });
    });

    await t.test("each member's access is their own", async () => {
      const id = randomUUID();
      await sql`
        insert into repositories (id, workspace_id, name, url, description, default_branch)
        values (${id}, ${a}, 'tools', 'https://git.invalid/acme/tools', '', 'main')
      `;
      // Members see the workspace's repositories, with their own access.
      const { data: list } = await api(`/workspaces/${aSlug}/repositories`, { cookie: bob.cookie });
      assert.equal(list.repositories.find((r) => r.id === id).access, null);
      // …and can't change or delete them.
      await api(`/workspaces/${aSlug}/repositories/${id}`, {
        method: "PATCH",
        body: { description: "Mine" },
        status: 403,
        cookie: bob.cookie,
      });
      await api(`/workspaces/${aSlug}/repositories/${id}`, { method: "DELETE", status: 403, cookie: bob.cookie });

      // Without a credential for the host there is nothing to connect with.
      const none = await api(`/workspaces/${aSlug}/repositories/${id}/access`, {
        method: "PUT",
        status: 422,
        cookie: bob.cookie,
      });
      assert.match(none.data.error, /Git access/);
      // Someone else's credential is refused before the host is asked.
      const { data: adas } = await api(`/account/git-credentials`);
      await api(`/workspaces/${aSlug}/repositories/${id}/access`, {
        method: "PUT",
        body: { credentialId: adas.credentials[0].id },
        status: 404,
        cookie: bob.cookie,
      });
      // A token whose host can't be reached records nothing.
      const { data: bobToken } = await api(`/account/git-credentials`, {
        method: "POST",
        body: { name: "Invalid host", host: "git.invalid", token: "secret-token-1234" },
        status: 201,
        cookie: bob.cookie,
      });
      assert.equal(bobToken.connected, 0);
      await api(`/workspaces/${aSlug}/repositories/${id}/access`, {
        method: "PUT",
        body: { credentialId: bobToken.credential.id },
        status: 502,
        cookie: bob.cookie,
      });
      const rows = await sql`select 1 from repository_access where repository_id = ${id}`;
      assert.equal(rows.length, 0);

      // Removing access is any member's own business, and idempotent.
      await sql`
        insert into repository_access (repository_id, user_id, credential_id)
        values (${id}, ${bob.userId}, ${bobToken.credential.id})`;
      const { data: connected } = await api(`/workspaces/${aSlug}/repositories`, { cookie: bob.cookie });
      assert.deepEqual(connected.repositories.find((r) => r.id === id).access, {
        credentialId: bobToken.credential.id,
        credentialName: "Invalid host",
        kind: "token",
      });
      const { data: credentials } = await api(`/account/git-credentials`, { cookie: bob.cookie });
      assert.equal(credentials.credentials[0].repositories, 1);
      // Ada still sees no access of her own.
      const { data: adaList } = await api(`/workspaces/${aSlug}/repositories`);
      assert.equal(adaList.repositories.find((r) => r.id === id).access, null);
      const { data: removed } = await api(`/workspaces/${aSlug}/repositories/${id}/access`, {
        method: "DELETE",
        cookie: bob.cookie,
      });
      assert.equal(removed.repository.access, null);
      await api(`/workspaces/${aSlug}/repositories/${id}/access`, { method: "DELETE", cookie: bob.cookie });
      await api(`/workspaces/${bSlug}/repositories/${id}/access`, { method: "DELETE", status: 404 });

      await api(`/account/git-credentials/${bobToken.credential.id}`, {
        method: "DELETE",
        status: 204,
        cookie: bob.cookie,
      });
      await sql`delete from repositories where id = ${id}`;
    });

    await t.test("runner git/access and git/state use the run token and the person's access", async () => {
      const { data: credentialList } = await api(`/account/git-credentials`);
      const credentialId = credentialList.credentials[0].id;
      const [web] = await sql`
        insert into repositories (workspace_id, name, url, description, default_branch)
        values (${a}, 'web', 'https://github.com/acme/web', 'The Next.js front end.', 'main')
        returning id
      `;
      await sql`
        insert into repositories (workspace_id, name, url, description, default_branch, public)
        values (${a}, 'public', 'https://github.com/acme/public', 'A public repository.', 'trunk', true)
      `;
      await sql`
        insert into repositories (workspace_id, name, url, description, default_branch)
        values (${a}, 'secret', 'https://github.com/acme/secret', 'Nobody connected it.', 'main')
      `;
      const [reference] = await sql`
        insert into repositories (workspace_id, name, url, description, default_branch, read_only)
        values (${a}, 'reference', 'https://github.com/acme/reference', 'Read-only reference.', 'main', true)
        returning id
      `;
      await sql`
        insert into repository_access (repository_id, user_id, credential_id)
        values (${web.id}, ${ada.userId}, ${credentialId}),
               (${reference.id}, ${ada.userId}, ${credentialId})`;
      const run = await runOf(aSlug);

      const read = await run.post(`/git/access`, { repository: "web", access: "read" });
      assert.deepEqual(read.data, {
        ok: true,
        repository: { name: "web", url: "https://github.com/acme/web", defaultBranch: "main" },
        auth: { username: "x-access-token", token },
      });

      const writePublic = await run.post(`/git/access`, { repository: "public", access: "write" });
      assert.equal(writePublic.data.ok, false);
      assert.match(writePublic.data.error, /public.*can't be pushed/);
      const readPublic = await run.post(`/git/access`, { repository: "public", access: "read" });
      assert.deepEqual(readPublic.data.auth, null);

      // Read-only repositories can be cloned with the person's access, never pushed.
      const readReference = await run.post(`/git/access`, { repository: "reference", access: "read" });
      assert.deepEqual(readReference.data, {
        ok: true,
        repository: { name: "reference", url: "https://github.com/acme/reference", defaultBranch: "main" },
        auth: { username: "x-access-token", token },
      });
      const writeReference = await run.post(`/git/access`, { repository: "reference", access: "write" });
      assert.equal(writeReference.data.ok, false);
      assert.match(writeReference.data.error, /reference is read-only in this workspace/);

      // A workspace repository the person has no access to is refused, and
      // isn't offered.
      const secret = await run.post(`/git/access`, { repository: "secret", access: "read" });
      assert.equal(secret.data.ok, false);
      assert.match(secret.data.error, /has no git access to it/);
      const unknown = await run.post(`/git/access`, { repository: "nope", access: "read" });
      assert.equal(unknown.data.ok, false);
      assert.match(unknown.data.error, /You can use: public, reference, web\./);

      await run.post(
        `/git/state`,
        {
          repositories: [
            { repository: "web", branch: "apex/1a2b3c4d", baseBranch: "main", pushedSha: "abc1234" },
            { repository: "unknown", branch: "apex/nope", baseBranch: "main", pushedSha: null },
          ],
        },
        204
      );
      await run.post(
        `/git/state`,
        { repositories: [{ repository: "web", branch: "apex/1a2b3c4d", baseBranch: "main", pushedSha: null }] },
        204
      );
      const [stored] = await sql`
        select branch, base_branch, pushed_sha from session_repositories
        where session_id = ${run.sessionId}
      `;
      assert.equal(stored.branch, "apex/1a2b3c4d");
      assert.equal(stored.base_branch, "main");
      assert.equal(stored.pushed_sha, "abc1234");

      const { data: detail } = await api(`/sessions/${run.sessionId}`, { workspace: aSlug });
      assert.equal(detail.session.repositories.length, 1);
      assert.equal(detail.session.repositories[0].name, "web");
      assert.equal(detail.session.repositories[0].branch, "apex/1a2b3c4d");
      assert.equal(detail.session.repositories[0].readOnly, false);

      const assignment = await run.fetchAssignment();
      const workBranch = `apex/${run.sessionId.replaceAll("-", "").slice(0, 8)}`;
      assert.equal(assignment.git.workBranch, workBranch);
      assert.deepEqual(assignment.git.restore, [{ repository: "web", branch: "apex/1a2b3c4d", baseBranch: "main" }]);
      assert.deepEqual(assignment.git.author, {
        name: "Manager (ApexBuild)",
        email: "agents@apexagent.invalid",
      });
      assert.match(assignment.environment, /# Repositories/);
      assert.match(assignment.environment, /- web \(default branch main\)/);
      assert.match(assignment.environment, /- public \(default branch trunk\)/);
      assert.match(assignment.environment, /- reference \(default branch main, read-only\): Read-only reference\./);
      assert.match(assignment.environment, /Repositories marked read-only can be cloned and read, but nothing can be pushed to them/);
      assert.doesNotMatch(assignment.environment, /secret/);
      // The person's commit author replaces both, for runs fetched from now on.
      await api(`/account/git-author`, {
        method: "PUT",
        body: { name: "Ada Lovelace", email: "ada@example.com" },
      });
      const authored = await run.fetchAssignment();
      assert.deepEqual(authored.git.author, { name: "Ada Lovelace", email: "ada@example.com" });

      // Bob shares the workspace but has no access to web: his sessions don't
      // see it, can't clone it, and don't restore it.
      const bobRun = await runOf(aSlug, bob.cookie);
      const bobRead = await bobRun.post(`/git/access`, { repository: "web", access: "read" });
      assert.equal(bobRead.data.ok, false);
      assert.match(bobRead.data.error, /web is one of the workspace's repositories, but the person this session works for has no git access to it/);
      const bobPublic = await bobRun.post(`/git/access`, { repository: "public", access: "read" });
      assert.equal(bobPublic.data.ok, true);
      await sql`
        insert into session_repositories (session_id, repository_id, branch, base_branch)
        values (${bobRun.sessionId}, ${web.id}, 'apex/bob', 'main')`;
      const bobAssignment = await bobRun.fetchAssignment();
      assert.deepEqual(bobAssignment.git.restore, []);
      assert.deepEqual(bobAssignment.git.author, { name: "Manager (ApexBuild)", email: "agents@apexagent.invalid" });
      assert.doesNotMatch(bobAssignment.environment, /- web /);
      assert.match(bobAssignment.environment, /- public \(default branch trunk\)/);

      // The browser can't use the runner routes, and the runner can't use another token.
      await api(`/runner/runs/${run.runId}/git/access`, {
        method: "POST",
        body: { repository: "web", access: "read" },
        status: 404,
      });
      await api(`/runner/runs/${run.runId}/git/access`, {
        method: "POST",
        body: { repository: "web", access: "read" },
        headers: { Authorization: "Bearer wrong" },
        status: 404,
      });

      await sql`update runs set status = 'completed' where id = ${run.runId}`;
      await run.post(`/git/access`, { repository: "web", access: "read" }, 410);
      await run.post(`/git/state`, { repositories: [] }, 410);

      const [used] = await sql`select last_used_at from git_credentials where id = ${credentialId}`;
      assert.ok(used.last_used_at);

      // Deleting the token leaves its repository, and takes Ada's access to it.
      await api(`/account/git-credentials/${credentialId}`, { method: "DELETE", status: 204 });
      const [repository] = await sql`select id from repositories where id = ${web.id}`;
      assert.ok(repository);
      const access = await sql`select 1 from repository_access where repository_id = ${web.id}`;
      assert.equal(access.length, 0);
    });
  } finally {
    try {
      for (const id of workspaceIds) {
        await sql`delete from runs where session_id in (select id from sessions where workspace_id = ${id})`;
        await sql`delete from session_events where session_id in (select id from sessions where workspace_id = ${id})`;
        await sql`delete from messages where session_id in (select id from sessions where workspace_id = ${id})`;
        await sql`delete from subagents where workspace_id = ${id}`;
        await sql`delete from sessions where workspace_id = ${id}`;
        await sql`delete from repositories where workspace_id = ${id}`;
        await sql`delete from workspaces where id = ${id}`;
      }
    } finally {
      for (const id of userIds) await sql`delete from users where id = ${id}`;
    }
  }
});
