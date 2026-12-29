// `npm run image`: builds ApexBuild's own image as apexbuild:dev, which a
// worker in a checkout uses for containers. With Docker, or else Podman;
// `npm run image podman` chooses.
import { spawnSync } from "node:child_process";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const answers = (engine) => spawnSync(engine, ["info"], { stdio: "ignore", timeout: 15_000 }).status === 0;

const chosen = process.argv[2];
if (chosen && chosen !== "docker" && chosen !== "podman") throw new Error("Usage: npm run image [docker|podman]");
const engine = chosen ?? ["docker", "podman"].find(answers);
if (!engine) {
  console.error("Neither Docker nor Podman answers. Install one, or start it.");
  process.exit(1);
}
// The Dockerfile needs BuildKit, which Docker's classic builder isn't.
const build = engine === "docker" ? ["buildx", "build", "--load"] : ["build", "--layers"];
const { status, error } = spawnSync(engine, [...build, "--tag", "apexbuild:dev", root], { stdio: "inherit" });
if (error) console.error(`${engine}: ${error.message}`);
process.exit(status ?? 1);
