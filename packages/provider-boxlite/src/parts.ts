// What this package needs from provider-container, and nothing else in it: the
// relay to the server, the runtime at /opt/apex, and images in the engine. This
// is the one file to change to connect the two (README.md, "Connecting").
//
// `standaloneParts` does without provider-container. Its limits:
// - the helper has to reach the server's URL itself, so it doesn't work for the
//   worker inside the server's own container, whose URL is that container's
//   loopback. The provider then says so and refuses;
// - the runtime is what the helper's own image has. Its Node needs the box's
//   image to have libstdc++.
import type { ImageRequest } from "@apex/provider";
import { type EngineProviderOptions, INSTALL_LABEL, WORKER_LABEL } from "@apex/provider/engine";

import type { BoxRuntime, RelayTarget } from "./protocol.ts";

export interface ContainerParts {
  /** For every start of the helper: more arguments for its `run`, and what they give it. */
  helper(): Promise<{ args: string[]; relay: RelayTarget; runtime: BoxRuntime }>;
  /** Pull or build an image into the engine. */
  prepareImage(request: ImageRequest, hooks: { log(text: string): void }, signal: AbortSignal): Promise<EngineImage>;
  close?(): Promise<void>;
}

export type EngineImage = {
  /** What `save` and `inspect` take. */
  reference: string;
  /** The sandbox helper has its own copy now: the engine's may go, if it was made for this. */
  release(): Promise<void>;
};

const PULL_TIMEOUT_MS = 60 * 60_000;
const LOOPBACK = /^(localhost|127(\.\d+){3}|\[::1\])$/;

export function standaloneParts({ engine, backendUrl, installId, workerId, log }: EngineProviderOptions): ContainerParts {
  return {
    async helper() {
      const url = new URL(backendUrl);
      const args: string[] = [];
      if (LOOPBACK.test(url.hostname)) {
        url.hostname = "host.docker.internal";
        args.push("--add-host", "host.docker.internal:host-gateway");
      }
      return {
        args,
        relay: { url: url.href },
        // Where the root Dockerfile puts them.
        runtime: {
          mounts: [
            { host: "/usr/local", guest: "/opt/apex/node" },
            { host: "/app/runner", guest: "/opt/apex/runner" },
            { host: "/app/agents", guest: "/opt/apex/agents" },
          ],
          node: "/opt/apex/node/bin/node",
          runner: "/opt/apex/runner/index.js",
          env: {
            APEX_CLAUDE_PATH: "/opt/apex/agents/claude/claude",
            APEX_CODEX_PATH: "/opt/apex/agents/codex/bin/codex",
            PI_PACKAGE_DIR: "/opt/apex/agents/pi",
          },
        },
      };
    },

    async prepareImage(request, hooks, signal) {
      if (request.kind === "registry") {
        const known = await engine.run(["image", "inspect", "--format", "{{.Id}}", request.image], { signal }).catch(() => null);
        await engine.run(["pull", request.image], { signal, timeoutMs: PULL_TIMEOUT_MS, onOutput: hooks.log });
        return {
          reference: request.image,
          // One that was there before is somebody else's.
          release: async () => void (known ?? (await removeImage(request.image))),
        };
      }
      const reference = `apexbuild-sandbox:${request.id}`;
      await engine.run(
        [
          "build",
          "--tag", reference,
          "--label", `${INSTALL_LABEL}=${installId}`,
          "--label", `${WORKER_LABEL}=${workerId}`,
          "--file", `${request.directory}/${request.dockerfile}`,
          `${request.directory}/${request.context}`,
        ],
        { signal, timeoutMs: PULL_TIMEOUT_MS, onOutput: hooks.log },
      );
      // Only the name: the build's cache keeps the next one quick.
      return { reference, release: () => removeImage(reference) };
    },
  };

  async function removeImage(reference: string) {
    await engine.run(["image", "rm", reference]).catch((error) => log(`Couldn't remove ${reference}: ${error.message}`));
  }
}
