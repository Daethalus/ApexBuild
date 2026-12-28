import { cjk } from "@streamdown/cjk";
import { code } from "@streamdown/code";
import { math } from "@streamdown/math";
import type { DiagramPlugin, mermaid as mermaidPlugin } from "@streamdown/mermaid";
// Without it, KaTeX's copy of a formula for screen readers shows as text too.
import "katex/dist/katex.min.css";
import "./katex.css";

type MermaidConfig = Parameters<typeof mermaidPlugin.getMermaid>[0];

/** `@streamdown/mermaid`, loaded with the first diagram: mermaid is larger than the rest of the chat. */
const mermaid: DiagramPlugin = {
  name: "mermaid",
  type: "diagram",
  language: "mermaid",
  getMermaid(initial) {
    let config: MermaidConfig = initial;
    return {
      initialize(next) {
        config = next;
      },
      async render(id, source) {
        const plugin = (await import("@streamdown/mermaid")).mermaid;
        return plugin.getMermaid(config).render(id, source);
      },
    };
  },
};

/** What renders Markdown everywhere. Each language's highlighter grammar is loaded on demand too. */
export const streamdownPlugins = { cjk, code, math, mermaid };
