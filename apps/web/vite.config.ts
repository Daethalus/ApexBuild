import { fileURLToPath } from "node:url";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** The server `vite dev` hands `/api` and `/mcp` to. */
const server = process.env.APEX_DEV_SERVER ?? "http://localhost:3000";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: {
    port: 5173,
    // The Host and Origin headers stay the browser's (`changeOrigin` is off),
    // so the server's cross-site check sees one origin.
    proxy: { "/api": server, "/mcp": server },
  },
  build: {
    target: "es2022",
    // Large chunks are loaded only when a page needs them: Markdown with
    // highlighting and math, the workflow editor, mermaid, single grammars.
    chunkSizeWarningLimit: 1_200,
  },
});
