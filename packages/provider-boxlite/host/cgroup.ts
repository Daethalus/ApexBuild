// BoxLite limits a box's CPU with a cgroup of its own, and only warns when it
// can't make one. In a container it can't at first: controllers can't be handed
// down from a cgroup that has processes in it, and the container's has. Move
// them into a child, as Docker in Docker does. Before BoxLite is loaded.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const CONTROLLERS = ["cpu", "memory", "pids"];

/** Returns why limits won't work, or null. */
export function prepareCgroup(root = "/sys/fs/cgroup"): string | null {
  try {
    if (!existsSync(path.join(root, "cgroup.controllers"))) return "the machine doesn't use cgroup v2";
    const own = path.join(root, "helper");
    mkdirSync(own, { recursive: true });
    // More than once: a process may start another while they are moved.
    for (let round = 0; round < 10; round++) {
      const pids = readFileSync(path.join(root, "cgroup.procs"), "utf8").split("\n").filter(Boolean);
      if (!pids.length) break;
      for (const pid of pids) {
        try {
          writeFileSync(path.join(own, "cgroup.procs"), pid);
        } catch {
          // It ended meanwhile, or is a kernel thread.
        }
      }
    }
    const available = readFileSync(path.join(root, "cgroup.controllers"), "utf8").trim().split(/\s+/);
    const missing = CONTROLLERS.filter((name) => !available.includes(name));
    if (missing.length) return `the container has no ${missing.join(", ")} controller`;
    writeFileSync(path.join(root, "cgroup.subtree_control"), CONTROLLERS.map((name) => `+${name}`).join(" "));
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
