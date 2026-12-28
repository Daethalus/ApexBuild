// For the tests against real engines of both packages: what somebody who only
// has the workflow's log needs to understand a failure.
import type { ContainerEngine } from "@apex/provider/engine";

import { ownContainers, ownerFilters, type Owner } from "../src/names.ts";

const print = (title: string, text: string) => console.log(`\n=== ${title}\n${text.trim() || "(nothing)"}`);

async function show(engine: ContainerEngine, title: string, args: string[]) {
  const said = await engine.run(args, { timeoutMs: 30_000 }).then(({ stdout, stderr }) => stdout + stderr, (error: Error) => `failed: ${error.message}`);
  print(title, said);
}

/** Once, at the start: which engine this was. */
export async function printEngine(engine: ContainerEngine): Promise<void> {
  await show(engine, "Version", ["version"]);
  await show(engine, "Info", ["info"]);
}

/** After a test that failed: this worker's containers with their logs, and its volumes. */
export async function printState(engine: ContainerEngine, owner: Owner, test: string): Promise<void> {
  console.log(`\n######## After "${test}" failed`);
  await show(engine, "Containers", ["ps", "--all", ...ownerFilters(owner)]);
  await show(engine, "Volumes", ["volume", "ls", ...ownerFilters(owner)]);
  await show(engine, "Disk", ["system", "df"]);
  for (const { id, labels } of await ownContainers(engine, owner).catch(() => [])) {
    await show(engine, `Log of ${labels["build.apex.role"]} ${id.slice(0, 12)}`, ["logs", "--tail", "200", id]);
  }
}
