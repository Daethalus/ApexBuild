// Pi reads its package.json and themes from its package folder, which it looks
// for next to its own code: in a bundle, that is the wrong package. The
// packaged desktop app sets PI_PACKAGE_DIR; a bundle run in a checkout finds Pi
// in node_modules. This must run before Pi's modules do.
import { fileURLToPath } from "node:url";

if (!process.env.PI_PACKAGE_DIR) {
  try {
    const entry = import.meta.resolve("@earendil-works/pi-coding-agent");
    process.env.PI_PACKAGE_DIR = fileURLToPath(new URL("..", entry));
  } catch {
    // Not installed next to the bundle.
  }
}
