// Which model credentials a process gets (src/credentials.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import { MODEL_CREDENTIAL_ENV } from "@apex/protocol/model-secrets";

import { withoutModelCredentials } from "../src/credentials.ts";

test("no provider's credential is left, and everything else is", () => {
  const env = Object.fromEntries(MODEL_CREDENTIAL_ENV.map((name) => [name, "x"]));
  assert.deepEqual(
    withoutModelCredentials({ ...env, PATH: "/bin", DEPLOY_TOKEN: "mine", APEX_CREDENTIAL_ENV: "NEW_PROVIDER_KEY", NEW_PROVIDER_KEY: "x" }),
    { PATH: "/bin", DEPLOY_TOKEN: "mine", APEX_CREDENTIAL_ENV: "NEW_PROVIDER_KEY" }
  );
});

test("a runtime keeps its own, whatever the case of the name", () => {
  assert.deepEqual(withoutModelCredentials({ OpenAI_Api_Key: "a", opencode_api_key: "b" }, ["OPENCODE_API_KEY"]), {
    opencode_api_key: "b",
  });
});
