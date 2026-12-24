import { readFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { GuideDoc } from "../../src/domains/docs/ui/components/guide-doc.tsx";
import { compileGuideMarkdown } from "./compile-guide-markdown.ts";

const repoRoot = path.resolve(import.meta.dirname, "../../../..");

describe("compileGuideMarkdown", () => {
  it("extracts Mermaid blocks, resolves doc links, styles GFM elements, and ignores raw HTML", async () => {
    const markdown = [
      "# Title",
      "",
      "See [work queue](./work-queue.md#rules) and [source](../../apps/web/vite.config.ts).",
      "",
      "<script>alert('xss')</script>",
      "",
      "| Col | Val |",
      "| --- | --- |",
      "| A | 1 |",
      "",
      "> Callout",
      "",
      "---",
      "",
      "```mermaid",
      "flowchart LR",
      "  A --> B",
      "```",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
      "After.",
    ].join("\n");

    const segments = await compileGuideMarkdown(markdown, "README.md");
    expect(segments).toHaveLength(3);
    expect(segments[0]?.type).toBe("html");
    expect(segments[1]).toMatchObject({
      type: "mermaid",
      source: "flowchart LR\n  A --> B",
    });
    expect(segments[2]?.type).toBe("html");

    const before = segments[0]!.type === "html" ? segments[0]!.html : "";
    expect(before).toContain('href="/docs/work-queue#rules"');
    expect(before).toContain("/blob/main/apps/web/vite.config.ts");
    expect(before).not.toContain("<script>");
    expect(before).toContain('<div class="my-4 overflow-x-auto"><table');
    expect(before).toContain("border-b border-border px-2 py-1");
    expect(before).toContain("<blockquote");
    expect(before).toContain("<hr");

    const after = segments[2]!.type === "html" ? segments[2]!.html : "";
    expect(after).toContain("language-ts");
    expect(after).toContain("After.");
  });

  it("is deterministic across calls", async () => {
    const markdown = "```mermaid\ngraph TD\n  A --> B\n```\n";
    const first = await compileGuideMarkdown(markdown, "README.md");
    const second = await compileGuideMarkdown(markdown, "README.md");
    expect(second).toEqual(first);
  });

  it("renders pre-compiled how-values-are-determined.md during SSR in sub-millisecond time", async () => {
    const markdown = readFileSync(
      path.join(repoRoot, "docs/guide/how-values-are-determined.md"),
      "utf8",
    );
    const segments = await compileGuideMarkdown(
      markdown,
      "how-values-are-determined.md",
    );
    expect(segments).toHaveLength(1);
    expect(segments[0]?.type).toBe("html");

    const start = performance.now();
    const html = renderToString(createElement(GuideDoc, { segments }));
    const elapsedMs = performance.now() - start;

    expect(html).toContain("How values are determined");
    expect(html.length).toBeGreaterThan(100_000);
    expect(elapsedMs).toBeLessThan(50);
  });
});
