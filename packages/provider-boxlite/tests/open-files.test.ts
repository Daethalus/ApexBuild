// How many files a box can use at a time: `real.test.ts` has a box that does.
import assert from "node:assert/strict";
import { test } from "node:test";

import { openFiles } from "../host/boxlite.ts";

const limits = (soft: string, hard: string) => `Limit                     Soft Limit           Hard Limit           Units
Max processes             1024                 2048                 processes
Max open files            ${soft.padEnd(20)} ${hard.padEnd(20)} files
Max locked memory         8388608              8388608              bytes
`;

test("a box gets a million open files, or what the helper itself may have", () => {
  assert.equal(openFiles(limits("1048576", "1048576")), 1_048_576);
  assert.equal(openFiles(limits("1024", "unlimited")), 1_048_576);
  assert.equal(openFiles(limits("1024", "1073741816")), 1_048_576);
  assert.equal(openFiles(limits("1024", "524288")), 524_288, "a rootless engine can't give more");
  assert.equal(openFiles("something else"), 1_048_576);
});
