import { fileURLToPath } from "node:url";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/** KaTeX lists each font as woff2, woff and ttf. Every browser takes the first, so only it is shipped. */
const katexWoff2Only: Plugin = {
  name: "apex-katex-woff2",
  enforce: "pre",
  transform(css, id) {
    if (!id.endsWith("/katex/dist/katex.min.css")) return;
    return css.replace(/,url\([^)]*\.(?:woff|ttf)\) format\("\w+"\)/g, "");
  },
};

/** The server `vite dev` hands `/api` and `/mcp` to. */
const server = process.env.APEX_DEV_SERVER ?? "http://localhost:3000";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [katexWoff2Only, react(), tailwindcss()],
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
