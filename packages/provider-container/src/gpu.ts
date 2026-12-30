// NVIDIA GPUs in containers (docs/runtimes.md §3).
import type { ContainerEngine } from "@apex/provider/engine";
import { GPU_LOAD_ARGS, GpuLoad, withoutSamples } from "@apex/provider/gpu-load";

import { errorText, failureText, isPodman } from "./engine.ts";
import { CREATE_TIMEOUT_MS, type HelperContext } from "./helper.ts";
import { containerLabels, removeForSure, uniqueName } from "./names.ts";

/** `create` options that give a container every GPU. */
export function gpuOptions(engine: ContainerEngine): string[] {
  // Podman takes the devices from NVIDIA's CDI description; Docker's client
  // passes such a name on to it. SELinux would keep containers from the device
  // files, which is why NVIDIA's own instructions turn its labels off.
  return isPodman(engine) ? ["--device", "nvidia.com/gpu=all", "--security-opt", "label=disable"] : ["--gpus", "all"];
}

export const GPU_QUERY = ["--query-gpu=name", "--format=csv,noheader"];

/** What a person can do about a container that couldn't get the GPU. */
export function gpuProblem(engine: ContainerEngine, error: unknown): string {
  const text = `${errorText(error)}\n${(error as { stderr?: string }).stderr ?? ""}`;
  if (/driver\/library version mismatch/i.test(text)) {
    return "The NVIDIA driver was updated while the machine was running. Restart it.";
  }
  if (/couldn't communicate with the NVIDIA driver|nvml error|driver not loaded|libnvidia-ml/i.test(text)) {
    return "The NVIDIA driver doesn't answer. Install it on the machine, or restart it.";
  }
  if (/could not select device driver|unknown or invalid runtime/i.test(text)) {
    return "Docker can't pass on a GPU. Install the NVIDIA Container Toolkit, run nvidia-ctk runtime configure --runtime=docker, and restart Docker.";
  }
  if (/unresolvable CDI|nvidia\.com\/gpu|stat .*nvidia/i.test(text) && isPodman(engine)) {
    return "Podman knows no NVIDIA GPU. Install the NVIDIA Container Toolkit and run nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml.";
  }
  if (/nvidia-smi.*(not found|no such file)/i.test(text)) return "The machine has no NVIDIA driver that containers can use.";
  return `A container couldn't use the GPU: ${errorText(error)}`;
}

/**
 * `nvidia-smi` as a child, so that the container ends with either: with it, or
 * with the worker, whose end closes stdin. What runs in the background gets
 * no stdin from the shell, hence the copy.
 */
const LOAD_SCRIPT = 'exec 3<&0; nvidia-smi "$@" & gpu=$!; (cat <&3 >/dev/null; kill $gpu) & wait $gpu';

/** How busy the GPUs are, from a container that has them: a worker in a container has none itself. */
export function containerGpuLoad({ engine, owner, log }: HelperContext, image: string): GpuLoad {
  return new GpuLoad({
    log,
    async run(out, signal) {
      const name = uniqueName(owner, "gpu");
      try {
        await engine.run(
          [
            "create",
            "--name",
            name,
            "--pull",
            "never",
            "--interactive",
            "--no-healthcheck",
            "--user",
            "0:0",
            "--network",
            "none",
            // A line every second, for as long as the worker runs.
            "--log-driver",
            "none",
            ...containerLabels(owner, "gpu"),
            ...gpuOptions(engine),
            "--entrypoint",
            "/bin/sh",
            image,
            "-c",
            LOAD_SCRIPT,
            "sh",
            ...GPU_LOAD_ARGS,
          ],
          { timeoutMs: CREATE_TIMEOUT_MS }
        );
        if (signal.aborted) return "stopped";
        const process = engine.start(["start", "--attach", "--interactive", name]);
        const stop = () => process.kill();
        signal.addEventListener("abort", stop, { once: true });
        let said = "";
        // `nvidia-smi` says on stdout what is wrong.
        const listen = (text: string) => (said = (said + text).slice(-2_000));
        process.stdout.setEncoding("utf8").on("data", (text: string) => {
          listen(text);
          out(text);
        });
        process.stderr.setEncoding("utf8").on("data", listen);
        const { code } = await process.exited;
        signal.removeEventListener("abort", stop);
        return code === 0 ? "nvidia-smi ended." : gpuProblem(engine, new Error(failureText(withoutSamples(said)) || `nvidia-smi failed (${code}).`));
      } catch (error) {
        return gpuProblem(engine, error);
      } finally {
        await removeForSure(engine, name, log);
      }
    },
  });
}
