// The bundle's entry point: what only a bundled runner needs, then the runner.
import "./parent-watch.mjs";
import "./pi-package-dir.mjs";

// Pi loads its sign-in flows and Bedrock through computed specifiers, which a
// bundler can't follow. These register literal imports, so they are bundled.
import { registerLazyBedrockProvider } from "@earendil-works/pi-ai/lazy-bedrock-provider";
import { registerLazyOAuthFlows } from "@earendil-works/pi-ai/lazy-oauth";

import "../src/index.ts";

registerLazyBedrockProvider();
registerLazyOAuthFlows();
