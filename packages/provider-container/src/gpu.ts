// NVIDIA GPUs in containers (docs/runtimes.md §3).
import type { ContainerEngine } from "@apex/provider/engine";

import { errorText, isPodman } from "./engine.ts";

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
