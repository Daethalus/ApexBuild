// Runs in Docker or Podman containers. Design: docs/runtimes.md §3 to §5.
export { detect, type Detected, type DetectOptions } from "./detect.ts";
export { createContainerProvider } from "./provider.ts";

// For providers that also stand on an engine, like BoxLite's.
export { ensureApexImage, findSelf, inspectImage, type ImageInfo, type SelfSources } from "./apex-image.ts";
export { CliEngine, isPodman } from "./engine.ts";
export { containerEnvironment, extraCertificates } from "./environment.ts";
export { runHelper, RUNTIME_DIR, RUNTIME_MOUNT, RUNTIME_NODE, type HelperContext, type HelperOptions } from "./helper.ts";
export { checkImage, ContainerImages, type MadeImage } from "./images.ts";
export {
  containerLabels, createVolume, listVolumes, ownContainers, ownerLabels, ownVolume, prefixOf, removeContainer, removeForSure, removeLeftovers, removeVolume,
  uniqueName, volumeLabels, type Owner,
} from "./names.ts";
export { downloadBuild, replaceContainer, startReplacement, whyNotUpdatable } from "./self-update.ts";
export { prepareDefaultImage } from "./default-image.ts";
export { deleteContainerCopies, RepositoryCopies, sandboxCopiesVolume } from "./repository-copies.ts";
export { deleteOldRelayVolumes, RELAY_MOUNT, RELAY_SOCKET, startRelay, type Relay, type RelayOptions } from "./relay.ts";
export { claimSandboxVolumes, SANDBOX_FILES_MOUNT, sandboxVolumes } from "./sandbox-volumes.ts";
export { bothKinds, SessionVolumes } from "./session-data.ts";
export { deleteOldRuntimeVolumes, fillRuntimeVolume, openRuntimeVolume, runtimePaths, type RuntimeVolume } from "./runtime-volume.ts";
