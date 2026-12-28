import { useAppMode } from "@/lib/app-mode";

import { WorkerSettingsScreen } from "./worker-settings-screen";
import { WorkersScreen } from "./workers-screen";

/**
 * `/settings/workers`: the server's workers, or in the desktop app the
 * settings of its one worker, this computer.
 */
export function WorkersPage() {
  return useAppMode() === "local" ? <WorkerSettingsScreen id={null} /> : <WorkersScreen />;
}
