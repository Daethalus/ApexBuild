// The tests every provider has to pass (packages/provider/src/testing.ts).
import "../../../scripts/test-env.ts";

import { contractTests } from "@apex/provider/testing";

import { skip, type World, world } from "./harness.ts";

if (!skip) {
  let current: World | undefined;
  contractTests({
    name: "boxlite",
    async createProvider(env) {
      current = await world();
      return current.provider({}, env);
    },
    cleanup: () => current?.end(),
  });
}
