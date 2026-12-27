// The route table the server mounts is generated (`npm run routes`).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { routeTable, TABLE } from "../scripts/generate-routes.ts";

test("src/routes/index.ts lists every route module; `npm run routes` updates it", () => {
  assert.equal(readFileSync(TABLE, "utf8"), routeTable());
});
