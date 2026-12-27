// What the worker believes from an HTTP answer: only an Apex answer marked
// `X-Apex-Api: 1`. Everything comes from a stubbed `fetch`, so these run
// without a backend.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ClaimRequest, Heartbeat, SandboxExit } from "@apex/protocol/dispatch";
import { PROTOCOL_VERSION } from "@apex/protocol/version";

import {
  Backend,
  WorkerAuthError,
  WorkerForbiddenError,
  WorkerProtocolError,
  WorkerTakenOverError,
} from "../src/backend.ts";

type Call = { url: string; headers: Headers; body: string };
type Reply = Response | ((call: Call) => Response | Promise<Response>);

/**
 * Answer every request from `replies`, in order, repeating the last one.
 * Records what was sent. Restores `fetch` when `restore()` is called.
 */
function stubFetch(replies: Reply[]) {
  const calls: Call[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const call: Call = {
      url: String(input),
      headers: new Headers(init.headers),
      body: String(init.body ?? ""),
    };
    calls.push(call);
    const reply = replies.length > 1 ? replies.shift()! : replies[0];
    if (!reply) throw new Error(`unexpected request: ${call.url}`);
    // A fresh clone each time: one Response's body can only be read once.
    return typeof reply === "function" ? reply(call) : reply.clone();
  }) as typeof fetch;
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}

/** The backend's own answer: marked with `X-Apex-Api: 1`. */
function apex(status: number, body: unknown = null, extra: Record<string, string> = {}) {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "x-apex-api": "1", ...extra },
  });
}

/** Something in front of the backend: a proxy's 404 page, a Cloudflare challenge. */
function notApex(status: number, body = "<html><body>404 page not found</body></html>") {
  return new Response(body, { status, headers: { "content-type": "text/html" } });
}

const claimRequest: ClaimRequest = {
  workerId: "w-test",
  instanceId: "i-test",
  slots: 1,
  provider: "fake",
  isolation: "none",
};

const heartbeatReport: Heartbeat = {
  workerId: "w-test",
  instanceId: "i-test",
  provider: "fake",
  isolation: "none",
  slots: 1,
  sandboxes: [],
};

const exitReport: SandboxExit = {
  workerId: "w-test",
  instanceId: "i-test",
  attempt: 1,
  stage: "run",
};

function backend() {
  return new Backend("http://backend.test", "token");
}

test("every request says which protocol it speaks", async () => {
  const fetch = stubFetch([apex(200, { runs: [] }), apex(200, { destroy: [] }), apex(204)]);
  try {
    const client = backend();
    await client.claim(claimRequest, new AbortController().signal);
    await client.heartbeat(heartbeatReport);
    await client.sandboxExited("run-1", exitReport);

    assert.equal(fetch.calls.length, 3);
    for (const call of fetch.calls) {
      assert.equal(call.headers.get("x-apex-protocol"), String(PROTOCOL_VERSION));
      assert.equal(call.headers.get("authorization"), "Bearer token");
      assert.match(call.url, /^http:\/\/backend\.test\/api\/worker\//);
    }
    assert.match(fetch.calls[0].url, /\/claim$/);
    assert.match(fetch.calls[1].url, /\/heartbeat$/);
    assert.match(fetch.calls[2].url, /\/sandboxes\/run-1\/exited$/);
  } finally {
    fetch.restore();
  }
});

test("an unmarked 409 is retryable, not a takeover", async () => {
  const fetch = stubFetch([notApex(409, "Conflict"), apex(204)]);
  try {
    const client = backend();
    await assert.rejects(
      client.claim(claimRequest, new AbortController().signal),
      (err: Error) => {
        assert.ok(!(err instanceof WorkerTakenOverError), "a proxy's 409 is not a takeover");
        assert.match(err.message, /HTTP 409 from something that isn't Apex/);
        assert.match(err.message, /Conflict/, "the proxy's body is kept");
        return true;
      }
    );
    // Retryable means the client tries again: the exit report goes through
    // once the real backend answers.
    await client.sandboxExited("run-1", exitReport);
    assert.equal(fetch.calls.length, 2);
  } finally {
    fetch.restore();
  }
});

test("a marked 409 is a takeover", async () => {
  const fetch = stubFetch([apex(409, { error: "This worker id is in use by another instance." })]);
  try {
    await assert.rejects(
      backend().claim(claimRequest, new AbortController().signal),
      (err: Error) => {
        assert.ok(err instanceof WorkerTakenOverError);
        assert.equal(err.message, "This worker id is in use by another instance.");
        return true;
      }
    );
  } finally {
    fetch.restore();
  }
});

test("a marked 426 says this worker is too old", async () => {
  const fetch = stubFetch([
    apex(426, {
      error: "This client speaks protocol version 1; this backend accepts 2 and 3.",
    }),
  ]);
  try {
    await assert.rejects(
      backend().heartbeat(heartbeatReport),
      (err: Error) => {
        assert.ok(err instanceof WorkerProtocolError);
        assert.match(err.message, /^This worker is too old for the backend\./);
        assert.match(err.message, /accepts 2 and 3/);
        return true;
      }
    );
  } finally {
    fetch.restore();
  }
});

test("an unmarked 426 is a proxy's and is retried", async () => {
  const fetch = stubFetch([notApex(426, "Upgrade Required"), apex(204)]);
  try {
    const client = backend();
    await assert.rejects(
      client.claim(claimRequest, new AbortController().signal),
      /HTTP 426 from something that isn't Apex/
    );
    await client.sandboxExited("run-1", exitReport);
  } finally {
    fetch.restore();
  }
});

test("a marked 401 is a bad token, an unmarked one is retried", async () => {
  const fetch = stubFetch([apex(401, { error: "Unauthorized" }), notApex(401), apex(204)]);
  try {
    const client = backend();
    await assert.rejects(
      client.claim(claimRequest, new AbortController().signal),
      (err: Error) => {
        assert.ok(err instanceof WorkerAuthError);
        assert.equal(err.message, "Unauthorized");
        return true;
      }
    );
    await client.sandboxExited("run-1", exitReport);
  } finally {
    fetch.restore();
  }
});

test("a marked 403 is refused, an unmarked one is retried", async () => {
  const fetch = stubFetch([
    apex(403, { error: "This backend doesn't accept this worker." }),
    notApex(403, "<html>Just a moment…</html>"),
    apex(204),
  ]);
  try {
    const client = backend();
    await assert.rejects(
      client.claim(claimRequest, new AbortController().signal),
      (err: Error) => {
        assert.ok(err instanceof WorkerForbiddenError);
        assert.match(err.message, /doesn't accept this worker/);
        return true;
      }
    );
    // A Cloudflare challenge during a report: the sandbox's exit is not lost.
    await client.sandboxExited("run-1", exitReport);
  } finally {
    fetch.restore();
  }
});

test("a marked 404 is an error but is not retried", async () => {
  const fetch = stubFetch([apex(404, { error: "Not found" })]);
  try {
    const client = backend();
    await assert.rejects(
      client.sandboxExited("run-1", exitReport),
      /HTTP 404/
    );
    assert.equal(fetch.calls.length, 1, "only a retryable answer is retried");
  } finally {
    fetch.restore();
  }
});

test("429 and 5xx stay retryable, marked or not", async () => {
  const fetch = stubFetch([apex(503, { error: "Restarting" }), notApex(500, "Internal error"), apex(204)]);
  try {
    const client = backend();
    await client.sandboxExited("run-1", exitReport);
    assert.equal(fetch.calls.length, 3, "503, then 500, then through");
  } finally {
    fetch.restore();
  }
});

test("a proxy's page is shortened for the log", async () => {
  const fetch = stubFetch([notApex(404, `<html>${"x".repeat(5_000)}</html>`)]);
  try {
    await assert.rejects(
      backend().claim(claimRequest, new AbortController().signal),
      (err: Error) => {
        assert.match(err.message, /^HTTP 404 from something that isn't Apex: <html>/);
        assert.ok(err.message.length < 400, `message is ${err.message.length} chars`);
        return true;
      }
    );
  } finally {
    fetch.restore();
  }
});
