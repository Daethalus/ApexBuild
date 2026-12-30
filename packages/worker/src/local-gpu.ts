// How busy the GPUs are, from the `nvidia-smi` of the machine this process runs
// on. A worker in a container has none: there its provider asks.
import { spawn } from "node:child_process";

import { GPU_LOAD_ARGS, GpuLoad, withoutSamples } from "@apex/provider/gpu-load";

/** Not the worker's token, nor anybody's credentials. */
const PASSED_ON = /^(path|systemroot|windir|ld_library_path)$/i;

export type LocalGpuOptions = {
  env: Readonly<Record<string, string | undefined>>;
  log(...args: unknown[]): void;
};

export function localGpuLoad({ env, log }: LocalGpuOptions): GpuLoad {
  return new GpuLoad({
    log,
    run: (out, signal) =>
      new Promise((resolve, reject) => {
        const child = spawn("nvidia-smi", GPU_LOAD_ARGS, {
          env: Object.fromEntries(Object.entries(env).filter(([name]) => PASSED_ON.test(name))),
          stdio: ["ignore", "pipe", "ignore"],
          windowsHide: true,
        });
        const stop = () => child.kill();
        signal.addEventListener("abort", stop, { once: true });
        let said = "";
        child.stdout.setEncoding("utf8").on("data", (text: string) => {
          said = (said + text).slice(-2_000);
          out(text);
        });
        child.on("error", (error: NodeJS.ErrnoException) => {
          signal.removeEventListener("abort", stop);
          if (error.code === "ENOENT") resolve(null);
          else reject(error);
        });
        child.on("close", (code) => {
          signal.removeEventListener("abort", stop);
          resolve(withoutSamples(said).split("\n")[0]!.trim() || `nvidia-smi ended (${code ?? "killed"}).`);
        });
      }),
  });
}
