// `apexbuild replace-worker <container> <build>`: the helper that updates an
// external worker (docs/architecture.md §5.10). The worker starts it from the new
// build's image, with the engine's socket, and it puts a container of that build in
// the worker's place, or leaves the old one there.
import { replaceWorkerContainer } from "@apex/worker";

export async function replaceWorker([container, build]: string[]): Promise<void> {
  if (!container || !build) throw new Error("Usage: replace-worker <container> <build>");
  await replaceWorkerContainer(container, build, (...args) => console.log("[update]", ...args));
  console.log("[update] Done.");
  process.exit(0);
}
