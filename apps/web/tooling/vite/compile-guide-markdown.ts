import type { ComponentPropsWithoutRef, JSX } from "react";

import type { GuideSegment } from "../../src/domains/docs/guide-segments.ts";

type ElementProps<T extends keyof JSX.IntrinsicElements> =
  ComponentPropsWithoutRef<T> & { node?: unknown };

// Strip the `node` prop react-markdown injects so it doesn't hit the DOM.
function clean<T extends keyof JSX.IntrinsicElements>({
  node: _node,
  ...rest
}: ElementProps<T>) {
  return rest;
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

async function importDeps() {
  const [react, reactDomServer, reactMarkdown, remarkGfm, docPaths] =
    await Promise.all([
      import("react"),
      import("react-dom/server"),
      import("react-markdown"),
      import("remark-gfm"),
      import("../../src/domains/docs/ui/doc-paths.ts"),
    ]);
  return {
    createElement: react.createElement,
    isValidElement: react.isValidElement,
    renderToStaticMarkup: reactDomServer.renderToStaticMarkup,
    Markdown: reactMarkdown.default,
    remarkGfm: remarkGfm.default,
    resolveDocHref: docPaths.resolveDocHref,
  };
}

let depsPromise: ReturnType<typeof importDeps> | undefined;

function loadDeps() {
  depsPromise ??= importDeps();
  return depsPromise;
}

/**
 * Compile a repo guide Markdown document into static HTML segments plus
 * extracted Mermaid diagram blocks so neither the Worker nor browser runs
 * react-markdown / remark-gfm on docs routes.
 *
 * Pure JS (no Node built-ins) so the Vite plugin and browser preview tests
 * share the exact same output. Raw HTML in source Markdown is ignored by
 * react-markdown, matching the previous runtime renderer.
 */
export async function compileGuideMarkdown(
  markdown: string,
  sourcePath: string,
): Promise<GuideSegment[]> {
  const {
    createElement,
    isValidElement,
    renderToStaticMarkup,
    Markdown,
    remarkGfm,
    resolveDocHref,
  } = await loadDeps();

  const slotAttr = `data-cubby-mermaid-slot-${fnv1aHex(markdown)}`;
  const diagrams: string[] = [];

  const html = renderToStaticMarkup(
    createElement(
      Markdown,
      {
        remarkPlugins: [remarkGfm],
        components: {
          pre: (props: ElementProps<"pre">) => {
            const code = props.children;
            if (
              isValidElement<{ className?: string; children?: unknown }>(
                code,
              ) &&
              code.props.className?.split(" ").includes("language-mermaid") &&
              typeof code.props.children === "string"
            ) {
              const index = diagrams.length;
              diagrams.push(code.props.children.trim());
              return createElement("div", { [slotAttr]: String(index) });
            }
            return createElement("pre", clean(props));
          },
          a: (props: ElementProps<"a">) =>
            createElement(
              "a",
              {
                ...clean(props),
                href: props.href
                  ? resolveDocHref(props.href, sourcePath)
                  : undefined,
              },
              props.children,
            ),
          table: (props: ElementProps<"table">) =>
            createElement(
              "div",
              { className: "my-4 overflow-x-auto" },
              createElement("table", {
                className: "w-full border-collapse text-left text-sm",
                ...clean(props),
              }),
            ),
          th: (props: ElementProps<"th">) =>
            createElement("th", {
              className:
                "border-b border-border px-2 py-1 font-medium text-foreground",
              ...clean(props),
            }),
          td: (props: ElementProps<"td">) =>
            createElement("td", {
              className:
                "border-b border-border/50 px-2 py-1 align-top text-muted-foreground",
              ...clean(props),
            }),
          blockquote: (props: ElementProps<"blockquote">) =>
            createElement("blockquote", {
              className:
                "my-4 border-l border-primary/40 bg-muted/40 py-2 pl-2 text-muted-foreground",
              ...clean(props),
            }),
          hr: (props: ElementProps<"hr">) =>
            createElement("hr", {
              className: "my-6 border-border",
              ...clean(props),
            }),
        },
      },
      markdown,
    ),
  );

  const segments: GuideSegment[] = [];
  let cursor = 0;
  const appendHtml = (end: number, index: number) => {
    if (end <= cursor) return;
    const slice = html.slice(cursor, end);
    segments.push({
      key: `html-${index}-${fnv1aHex(slice)}`,
      type: "html",
      html: slice,
    });
  };
  for (let index = 0; index < diagrams.length; index++) {
    const marker = `<div ${slotAttr}="${index}"></div>`;
    const pos = html.indexOf(marker, cursor);
    if (pos === -1) {
      throw new Error(
        `[docs-prerender] Missing Mermaid placeholder ${index} while compiling ${sourcePath}`,
      );
    }
    appendHtml(pos, index);
    const source = diagrams[index]!;
    segments.push({
      key: `mermaid-${index}-${fnv1aHex(source)}`,
      type: "mermaid",
      source,
    });
    cursor = pos + marker.length;
  }
  appendHtml(html.length, diagrams.length);
  return segments;
}
