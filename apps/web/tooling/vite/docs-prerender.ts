import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Plugin } from "vite-plus";

import type { GuideSegment } from "../../src/domains/docs/ui/guide-segments.ts";
import { compileGuideMarkdown } from "./compile-guide-markdown.ts";

const repoRoot = path.resolve(import.meta.dirname, "../../../..");
const docsGuideRoot = path.join(repoRoot, "docs/guide");

const GUIDE_QUERY_PARAM = "cubby-guide";

/**
 * Pre-render `docs/guide/**\/*.md?cubby-guide` imports into static HTML +
 * Mermaid segment modules at build/dev time. Both client and SSR environments
 * share the in-memory content-keyed cache so each guide compiles once per edit
 * and ships zero runtime markdown parsing to the Worker or browser.
 */
export function docsPrerender(): Plugin {
  const cache = new Map<
    string,
    { content: string; segments: Promise<GuideSegment[]> }
  >();

  return {
    name: "cubby:docs-prerender",
    enforce: "pre",
    load: {
      filter: { id: /[?&]cubby-guide(?:=|&|$)/ },
      async handler(id) {
        const queryIndex = id.indexOf("?");
        if (queryIndex === -1) return null;
        const params = new URLSearchParams(id.slice(queryIndex + 1));
        if (!params.has(GUIDE_QUERY_PARAM)) return null;

        const filePath = path.resolve(id.slice(0, queryIndex));
        const relative = path.relative(docsGuideRoot, filePath);
        if (
          relative.startsWith("..") ||
          path.isAbsolute(relative) ||
          !relative.endsWith(".md")
        ) {
          return null;
        }

        this.addWatchFile(filePath);
        const sourcePath = relative.split(path.sep).join("/");
        const markdown = await readFile(filePath, "utf8");
        const cached = cache.get(sourcePath);
        let segmentsPromise: Promise<GuideSegment[]>;
        if (cached && cached.content === markdown) {
          segmentsPromise = cached.segments;
        } else {
          segmentsPromise = compileGuideMarkdown(markdown, sourcePath);
          cache.set(sourcePath, {
            content: markdown,
            segments: segmentsPromise,
          });
        }
        const segments = await segmentsPromise;
        return `export default ${JSON.stringify(segments)};`;
      },
    },
  };
}
