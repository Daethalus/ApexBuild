// The sessions' files while sandboxes are turned off: carries out the server's
// actions (JSON on stdin) and prints what is left. provider-container starts it
// in an ordinary container, without BoxLite and its privileges
// (../../provider-container/src/sandbox-volumes.ts). It may be killed at any time.
import { text } from "node:stream/consumers";

import type { SessionAction } from "../src/protocol.ts";
import { SessionFiles } from "./session-files.ts";

// Tests run it outside of a container, below a directory of their own.
const root = `${process.env.APEX_TEST_ROOT ?? ""}/boxlite/sessions`;
const files = await SessionFiles.open(root, (...args) => console.error(...args));
const actions = JSON.parse((await text(process.stdin)) || "[]") as SessionAction[];
await files.apply(actions, new AbortController().signal);
await files.measured();
console.log(JSON.stringify({ sessions: files.list(), freeBytes: await files.freeBytes() }));
