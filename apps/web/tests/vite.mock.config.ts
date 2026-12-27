import { mergeConfig } from "vite";

import config from "../vite.config.ts";
import { mockApiPlugin } from "./mock/api.ts";

export default mergeConfig(config, {
  plugins: [mockApiPlugin()],
  preview: { port: 4173, strictPort: true },
});
