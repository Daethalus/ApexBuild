// Runs in Docker or Podman containers. Design: docs/runtimes.md §3 to §5.
export { detect, type Detected, type DetectOptions } from "./detect.ts";
export { createContainerProvider } from "./provider.ts";

// For providers that also stand on an engine, like BoxLite's.
export { ensureApexImage, findSelf, inspectImage, type ImageInfo } from "./apex-image.ts";
export { CliEngine, isPodman } from "./engine.ts";
export { containerEnvironment, extraCertificates } from "./environment.ts";
export { runHelper, RUNTIME_DIR, RUNTIME_MOUNT, RUNTIME_NODE, type HelperContext, type HelperOptions } from "./helper.ts";
export { checkImage, ContainerImages } from "./images.ts";
export {
  containerLabels, createVolume, listVolumes, ownerLabels, ownVolume, prefixOf, removeContainer, removeLeftovers, removeVolume, uniqueName,
  type Owner,
} from "./names.ts";
export { RELAY_MOUNT, RELAY_SOCKET, startRelay, type Relay, type RelayOptions } from "./relay.ts";
export { deleteOldRuntimeVolumes, openRuntimeVolume, type RuntimeVolume } from "./runtime-volume.ts";
