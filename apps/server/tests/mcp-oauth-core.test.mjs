// The rules of OAuth for MCP clients (docs/mcp.md §7): which redirect URIs can
// be registered and used, what a registration keeps, and which authorization
// requests are turned away. Pure units, no server:
//
//   npm run test:mcp-oauth-core -w app
import "./helpers/env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  authorizationParams,
  authorizationResponse,
  checkAuthorizationParams,
  mcpResource,
  parseRegistration,
  pkceMatches,
  redirectTarget,
  redirectUriAllowed,
  redirectUriProblem,
} from "../src/server/mcp-oauth-core.ts";

const RESOURCE = "https://mcp.example.com/mcp";

test("redirect URIs: https, this computer and app schemes; never anything a browser runs", () => {
  for (const uri of [
    "https://claude.ai/api/mcp/auth_callback",
    "http://localhost:8787/callback",
    "http://127.0.0.1/",
    "http://[::1]:4000/cb",
    "cursor://anysphere.cursor-retrieval/oauth/callback",
    "com.example.app:/oauth",
  ]) {
    assert.equal(redirectUriProblem(uri), null, uri);
  }
  for (const uri of [
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "data:text/html,hi",
    "file:///etc/passwd",
    "http://example.com/cb",
    "http://localhost.evil.test/cb",
    "https://user:pass@example.com/cb",
    "https://example.com/cb#fragment",
    " https://example.com/cb",
    "java\nscript:alert(1)",
    "/relative",
    "",
    42,
    `https://example.com/${"x".repeat(500)}`,
  ]) {
    assert.notEqual(redirectUriProblem(uri), null, String(uri));
  }
});

test("a request's redirect URI must be registered; only a port on this computer may differ", () => {
  const registered = ["https://claude.ai/cb", "http://127.0.0.1/cb", "cursor://app/cb"];
  assert.equal(redirectUriAllowed(registered, "https://claude.ai/cb"), true);
  assert.equal(redirectUriAllowed(registered, "cursor://app/cb"), true);
  assert.equal(redirectUriAllowed(registered, "http://127.0.0.1:51234/cb"), true);
  assert.equal(redirectUriAllowed(registered, "http://127.0.0.1:51234/other"), false);
  assert.equal(redirectUriAllowed(registered, "http://localhost:51234/cb"), false);
  assert.equal(redirectUriAllowed(registered, "https://claude.ai:8443/cb"), false);
  assert.equal(redirectUriAllowed(registered, "https://claude.ai/cb?x=1"), false);
  assert.equal(redirectUriAllowed(registered, "https://claude.ai.evil.test/cb"), false);
});

test("a registration keeps a harmless name and the redirect URIs", () => {
  assert.deepEqual(
    parseRegistration({
      client_name: "  Claude\n\u202Eedoc\u0000 ",
      redirect_uris: ["https://claude.ai/cb", "https://claude.ai/cb"],
      grant_types: ["authorization_code", "refresh_token"],
      token_endpoint_auth_method: "client_secret_post",
      logo_uri: "https://evil.test/logo.png",
    }),
    { name: "Claude edoc", redirectUris: ["https://claude.ai/cb"] }
  );
  assert.equal(parseRegistration({ redirect_uris: ["http://localhost/cb"] }).name, "MCP client");
  const code = (body) => {
    try {
      parseRegistration(body);
    } catch (error) {
      return error.code;
    }
  };
  assert.equal(code(null), "invalid_client_metadata");
  assert.equal(code([]), "invalid_client_metadata");
  assert.equal(code({}), "invalid_redirect_uri");
  assert.equal(code({ redirect_uris: [] }), "invalid_redirect_uri");
  assert.equal(code({ redirect_uris: ["javascript:alert(1)"] }), "invalid_redirect_uri");
  assert.equal(
    code({ redirect_uris: ["https://a.test/"], grant_types: ["client_credentials"] }),
    "invalid_client_metadata"
  );
});

test("an authorization request needs a code, S256 PKCE and this server's MCP endpoint", () => {
  const good = {
    response_type: "code",
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    code_challenge_method: "S256",
    resource: RESOURCE,
  };
  const code = (changes) => {
    try {
      checkAuthorizationParams({ ...good, ...changes }, RESOURCE);
      return null;
    } catch (error) {
      return error.code;
    }
  };
  assert.equal(code({}), null);
  assert.equal(code({ resource: "HTTPS://MCP.example.com:443/mcp/" }), null);
  assert.equal(code({ response_type: "token" }), "unsupported_response_type");
  assert.equal(code({ code_challenge_method: "plain" }), "invalid_request");
  assert.equal(code({ code_challenge_method: undefined }), "invalid_request");
  assert.equal(code({ code_challenge: undefined }), "invalid_request");
  // Another MCP server sending its users here to be handed a token.
  assert.equal(code({ resource: "https://evil.test/mcp" }), "invalid_target");
  assert.equal(code({ resource: undefined }), "invalid_target");
  assert.throws(() => authorizationParams({ resource: [RESOURCE, "https://evil.test/mcp"] }), /one resource/);
});

test("PKCE compares the verifier's SHA-256 (RFC 7636, appendix B)", () => {
  const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
  assert.equal(pkceMatches("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk", challenge), true);
  assert.equal(pkceMatches("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXx", challenge), false);
  assert.equal(pkceMatches(challenge, challenge), false);
  assert.equal(pkceMatches(undefined, challenge), false);
});

test("the answer goes back with state and iss, keeping the redirect URI's own query", () => {
  assert.equal(
    authorizationResponse("https://a.test/cb?x=1", "https://apex.test", "s t", { code: "c" }),
    "https://a.test/cb?x=1&code=c&state=s+t&iss=https%3A%2F%2Fapex.test"
  );
  assert.equal(
    authorizationResponse("cursor://app/cb", "https://apex.test", undefined, { error: "access_denied" }),
    "cursor://app/cb?error=access_denied&iss=https%3A%2F%2Fapex.test"
  );
  assert.deepEqual(redirectTarget("https://claude.ai/cb"), { kind: "site", label: "claude.ai" });
  assert.deepEqual(redirectTarget("http://127.0.0.1:99/cb"), { kind: "computer", label: "127.0.0.1:99" });
  assert.deepEqual(redirectTarget("cursor://app/cb"), { kind: "app", label: "cursor" });
});

test("OAuth is off without a usable APEX_MCP_PUBLIC_URL", () => {
  assert.equal(mcpResource({}), null);
  assert.equal(mcpResource({ APEX_MCP_PUBLIC_URL: "mcp.example.com" }), null);
  assert.equal(mcpResource({ APEX_MCP_PUBLIC_URL: "https://mcp.example.com/mcp#x" }), null);
  assert.equal(mcpResource({ APEX_MCP_PUBLIC_URL: " https://mcp.example.com/mcp/ " }), RESOURCE);
});
