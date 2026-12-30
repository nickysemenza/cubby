import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { cn } from "cn";
import {
  Children,
  type ComponentPropsWithoutRef,
  createContext,
  type ReactNode,
  useContext,
} from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";

import { entityDetailLink, isBrowserRoutedEntity } from "~/entity/entities";
import { selfLinkLabel } from "~/ui/primitives/link-label";

import { ShortcodeProse } from "./shortcode-prose";

/**
 * Markdown renderer for agent answers (and any short LLM-authored text).
 * Backed by react-markdown + remark-gfm (GitHub-flavored: tables, lists,
 * strikethrough). Element overrides keep it compact for dense surfaces like
 * the command palette rather than article-width `prose` spacing.
 *
 * Safe by default: react-markdown does not use dangerouslySetInnerHTML and
 * raw HTML in the source is not rendered.
 */

type ElementProps<T extends keyof React.JSX.IntrinsicElements> =
  ComponentPropsWithoutRef<T> & { node?: unknown };

// Strip the `node` prop react-markdown injects so it doesn't hit the DOM.
function clean<T extends keyof React.JSX.IntrinsicElements>({
  node: _node,
  ...rest
}: ElementProps<T>) {
  return rest;
}

const markdownAnchorClass =
  "text-primary underline underline-offset-2 hover:text-primary/80";

const linkifyTextChildren = (children: ReactNode) =>
  Children.map(children, (child) => {
    return typeof child === "string" ? (
      <ShortcodeProse>{child}</ShortcodeProse>
    ) : (
      child
    );
  });

const InsideMarkdownLink = createContext(false);

function InlineShortcodes({ children }: { children: ReactNode }) {
  return useContext(InsideMarkdownLink)
    ? children
    : linkifyTextChildren(children);
}

function markdownHeading(Tag: "h1" | "h2" | "h3", className: string) {
  return (props: ElementProps<"h1">) => {
    const { children, ...rest } = clean(props);
    return (
      <Tag className={className} {...rest}>
        {linkifyTextChildren(children)}
      </Tag>
    );
  };
}

const components = {
  p: (props: ElementProps<"p">) => (
    <p className="mb-2 leading-relaxed last:mb-0" {...clean(props)}>
      {linkifyTextChildren(props.children)}
    </p>
  ),
  ul: (props: ElementProps<"ul">) => (
    <ul
      className="mb-2 list-disc space-y-0.5 pl-4 last:mb-0" /* tight */
      {...clean(props)}
    />
  ),
  ol: (props: ElementProps<"ol">) => (
    <ol
      className="mb-2 list-decimal space-y-0.5 pl-4 last:mb-0" /* tight */
      {...clean(props)}
    />
  ),
  li: (props: ElementProps<"li">) => (
    <li className="leading-relaxed" {...clean(props)}>
      {linkifyTextChildren(props.children)}
    </li>
  ),
  strong: (props: ElementProps<"strong">) => (
    <strong className="font-semibold" {...clean(props)}>
      <InlineShortcodes>{props.children}</InlineShortcodes>
    </strong>
  ),
  em: (props: ElementProps<"em">) => (
    <em className="italic" {...clean(props)}>
      <InlineShortcodes>{props.children}</InlineShortcodes>
    </em>
  ),
  del: (props: ElementProps<"del">) => (
    <del {...clean(props)}>
      <InlineShortcodes>{props.children}</InlineShortcodes>
    </del>
  ),
  a: (props: ElementProps<"a">) => {
    const { href, children } = props;
    // A link whose visible text is just its own URL renders as a wall of raw
    // URL; show a short host+path label instead, keeping the full URL on hover.
    const text = typeof children === "string" ? children : null;
    const parsed = text === null ? null : parseShortcode(text);
    if (parsed && isBrowserRoutedEntity(parsed.type)) {
      const route = entityDetailLink(parsed.type, parsed.shortcode);
      if (
        href === route.to.replace("$shortcode", route.params.shortcode) ||
        href === `/${parsed.shortcode}`
      )
        return <ShortcodeProse>{parsed.shortcode}</ShortcodeProse>;
    }
    const label = text !== null && href ? selfLinkLabel(href, text) : null;
    return (
      <a
        className={markdownAnchorClass}
        target="_blank"
        rel="noopener noreferrer"
        title={label ? href : undefined}
        {...clean(props)}
      >
        <InsideMarkdownLink value={true}>
          {label ?? children}
        </InsideMarkdownLink>
      </a>
    );
  },
  img: (props: ElementProps<"img">) => {
    const { alt = "", ...rest } = clean(props);
    return (
      // Bounded thumbnail so a stray embed degrades gracefully instead of
      // rendering full-bleed. Project images live in the gallery, not notes.
      <img
        alt={alt}
        className="my-2 max-h-48 w-auto rounded-md"
        loading="lazy"
        {...rest}
      />
    );
  },
  code: (props: ElementProps<"code">) => (
    <code
      className="rounded bg-muted px-1 py-0.5 font-mono text-xs" /* tight */
      {...clean(props)}
    />
  ),
  pre: (props: ElementProps<"pre">) => (
    <pre
      className="mb-2 overflow-x-auto rounded-md bg-muted p-2 text-xs last:mb-0 [&>code]:bg-transparent [&>code]:p-0"
      {...clean(props)}
    />
  ),
  h1: markdownHeading("h1", "mb-1 font-heading text-base font-semibold"),
  h2: markdownHeading("h2", "mb-1 font-heading text-base font-semibold"),
  h3: markdownHeading("h3", "mb-1 font-heading text-sm font-semibold"),
  table: (props: ElementProps<"table">) => (
    <div className="mb-2 overflow-x-auto last:mb-0">
      {/* oxlint-disable-next-line react/forbid-elements -- Markdown tables render authored prose, not records. */}
      <table className="w-full text-left text-xs" {...clean(props)} />
    </div>
  ),
  th: (props: ElementProps<"th">) => (
    <th
      className="border-b border-border px-2 py-1 font-medium"
      {...clean(props)}
    >
      {linkifyTextChildren(props.children)}
    </th>
  ),
  td: (props: ElementProps<"td">) => (
    <td className="border-b border-border/50 px-2 py-1" {...clean(props)}>
      {linkifyTextChildren(props.children)}
    </td>
  ),
  blockquote: (props: ElementProps<"blockquote">) => (
    <blockquote
      className="mb-2 border-l-2 border-border pl-2 text-muted-foreground last:mb-0"
      {...clean(props)}
    >
      {linkifyTextChildren(props.children)}
    </blockquote>
  ),
};

export function MarkdownText({
  children,
  className,
}: {
  children: string;
  className?: string;
}) {
  return (
    <div className={cn("text-sm", className)}>
      <Markdown remarkPlugins={[remarkGfm]} components={components}>
        {children}
      </Markdown>
    </div>
  );
}
