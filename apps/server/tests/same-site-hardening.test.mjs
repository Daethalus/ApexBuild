// The cross-site request check, the `__Host-` cookie names, and cookie deletes a
// browser accepts for them.
import "./helpers/env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

import { checkCrossSite } from "../src/lib/cross-site.ts";
import { ApiResponse } from "../src/http/response.ts";
import { cookieName, secureCookies } from "../src/lib/auth/constants.ts";

/** A request as the check sees it, with lowercase header names. */
function request(method, pathname, headers = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { method, pathname, header: (name) => lower[name.toLowerCase()] ?? null };
}

test("safe methods and non-API paths are never checked", () => {
  for (const method of ["GET", "HEAD", "OPTIONS", "get"]) {
    assert.deepEqual(
      checkCrossSite(request(method, "/api/workspaces", { "Sec-Fetch-Site": "cross-site" })),
      { ok: true },
      method
    );
  }
  assert.deepEqual(
    checkCrossSite(request("POST", "/login", { "Sec-Fetch-Site": "cross-site" })),
    { ok: true }
  );
  assert.deepEqual(
    checkCrossSite(request("POST", "/apix", { "Sec-Fetch-Site": "cross-site" })),
    { ok: true }
  );
});

test("Sec-Fetch-Site: only same-origin and none pass", () => {
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    for (const [site, ok] of [
      ["same-origin", true],
      ["none", true],
      ["same-site", false],
      ["cross-site", false],
      ["SAME-SITE", false],
      ["bogus", false],
    ]) {
      const verdict = checkCrossSite(
        request(method, "/api/workspaces/acme/sessions", {
          "Sec-Fetch-Site": site,
          // Sec-Fetch-Site wins over a matching Origin.
          Origin: "https://apex.example.com",
          Host: "apex.example.com",
        })
      );
      assert.equal(verdict.ok, ok, `${method} ${site}`);
      if (!ok) assert.equal(verdict.site, site.toLowerCase());
    }
  }
});

test("the OAuth endpoints MCP clients call are open; the consent page's answer is not", () => {
  const post = (pathname) =>
    checkCrossSite(request("POST", pathname, { "Sec-Fetch-Site": "cross-site", Origin: "https://client.test" })).ok;
  assert.equal(post("/api/oauth/register"), true);
  assert.equal(post("/api/oauth/token"), true);
  assert.equal(post("/api/oauth/revoke"), true);
  assert.equal(post("/api/oauth/authorize"), false);
  assert.equal(post("/api/oauth/token/x"), false);
  assert.equal(post("/api/connected-apps/1"), false);
});

test("without Sec-Fetch-Site, Origin must be ApexBuild's host", () => {
  const post = (headers, publicUrl) =>
    checkCrossSite(request("POST", "/api/auth/login", headers), publicUrl).ok;

  // Not a browser: the CLI, the MCP server, curl.
  assert.equal(post({}), true);
  assert.equal(post({ Host: "apex.example.com" }), true);
  // Same host; the scheme is not compared (a TLS-terminating proxy).
  assert.equal(post({ Origin: "https://apex.example.com", Host: "apex.example.com" }), true);
  assert.equal(post({ Origin: "http://localhost:3000", Host: "localhost:3000" }), true);
  // A preview, another site, a sandboxed frame.
  assert.equal(post({ Origin: "https://p-1234.example.com", Host: "apex.example.com" }), false);
  assert.equal(post({ Origin: "https://evil.test", Host: "apex.example.com" }), false);
  assert.equal(post({ Origin: "null", Host: "apex.example.com" }), false);
  assert.equal(post({ Origin: "not a url", Host: "apex.example.com" }), false);
  // A port is part of the origin.
  assert.equal(post({ Origin: "http://localhost:3001", Host: "localhost:3000" }), false);
  // Behind a proxy: the forwarded host, or APEX_PUBLIC_URL.
  assert.equal(
    post({ Origin: "https://apex.example.com", Host: "app:3000", "X-Forwarded-Host": "apex.example.com, proxy" }),
    true
  );
  assert.equal(post({ Origin: "https://apex.example.com", Host: "app:3000" }, "https://apex.example.com/"), true);
  assert.equal(post({ Origin: "https://p-1.example.com", Host: "app:3000" }, "https://apex.example.com"), false);
});

test("token-authenticated and hook paths are exempt", () => {
  const headers = { "Sec-Fetch-Site": "cross-site", Origin: "https://evil.test" };
  for (const path of [
    "/api/runner/runs/r1/events",
    "/api/worker/heartbeat",
    "/api/hooks/workflows/w1/secret",
  ]) {
    assert.deepEqual(checkCrossSite(request("POST", path, headers)), { ok: true }, path);
  }
  // Only those prefixes: a lookalike is checked.
  assert.equal(checkCrossSite(request("POST", "/api/runners", headers)).ok, false);
  assert.equal(checkCrossSite(request("POST", "/api/hooksx/a", headers)).ok, false);
});

test("cookie names get __Host- with Secure cookies only", () => {
  assert.equal(secureCookies({ APEX_PUBLIC_URL: "https://apex.example.com" }), true);
  assert.equal(secureCookies({ APEX_PUBLIC_URL: "http://192.168.1.5:3000" }), false);
  assert.equal(cookieName("apex-session", { APEX_PUBLIC_URL: "https://apex.example.com" }), "__Host-apex-session");
  assert.equal(cookieName("apex_github_connect", { APEX_PUBLIC_URL: "https://apex.example.com" }), "__Host-apex_github_connect");
  assert.equal(cookieName("apex-session", { APEX_PUBLIC_URL: "http://192.168.1.5:3000" }), "apex-session");
  assert.equal(cookieName("apex-session", {}), "apex-session");
});

test("a cleared cookie carries Path=/ and, behind https, Secure", async () => {
  try {
    for (const env of ["https://apex.example.com", ""]) {
      process.env.APEX_PUBLIC_URL = env;
      const { clearCookie, setAuthCookie } = await import(`../src/server/auth-cookies.ts`);
      const response = ApiResponse.json({});
      clearCookie(response, "__Host-apex-oauth-next");
      setAuthCookie(response, "token", new Date(Date.now() + 60_000));
      const cookies = response.headers.getSetCookie();
      const cleared = cookies.find((line) => line.startsWith("__Host-apex-oauth-next="));
      assert.ok(cleared, cookies.join("\n"));
      assert.match(cleared, /Path=\//);
      assert.match(cleared, /Max-Age=0|Expires=Thu, 01 Jan 1970/);
      assert.match(cleared, /HttpOnly/);
      assert.doesNotMatch(cleared, /Domain=/i);
      if (env) assert.match(cleared, /Secure/);
      else assert.doesNotMatch(cleared, /Secure/);
      const session = cookies.find((line) => !line.startsWith("__Host-apex-oauth-next="));
      assert.match(session, /Path=\//);
      assert.match(session, /SameSite=lax/i);
    }
  } finally {
    delete process.env.APEX_PUBLIC_URL;
  }
});
