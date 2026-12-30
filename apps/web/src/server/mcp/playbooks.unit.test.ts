import { describe, expect, it } from "vite-plus/test";

import { markdownSection } from "./playbooks";

const markdown = [
  "# Example",
  "first",
  "````md",
  "~~~",
  "# Hidden by the opening fence",
  "```",
  "# Also hidden",
  "````",
  "still first",
  "# Example-1",
  "literal suffix",
  "# Example",
  "second",
  "# Example",
  "third",
].join("\n");

describe("playbook sections", () => {
  it.each(["\n", "\r\n"])(
    "keeps fenced headings out of section lookup with %j line endings",
    (ending) => {
      const source = markdown.replaceAll("\n", ending);
      const first = markdownSection(source, "Example");
      expect(first).toContain("still first");
      expect(first).not.toContain("literal suffix");
      expect(markdownSection(source, "#also-hidden")).toBeNull();
    },
  );

  it("assigns distinct anchors to repeated headings and literal suffixes", () => {
    expect(markdownSection(markdown, "#example-1")).toBe(
      "# Example-1\nliteral suffix",
    );
    expect(markdownSection(markdown, "#example-2")).toBe("# Example\nsecond");
    expect(markdownSection(markdown, "#example-3")).toBe("# Example\nthird");
  });
});
