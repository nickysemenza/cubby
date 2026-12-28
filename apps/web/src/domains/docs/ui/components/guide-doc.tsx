import type { GuideSegment } from "../../guide-segments";
import { MermaidDiagram } from "./mermaid-diagram";
import { Prose } from "./prose";

/**
 * Renders pre-compiled guide Markdown segments (produced at build/dev time by
 * `docsPrerender()`). Neither the Worker nor browser runs react-markdown or
 * remark-gfm for documentation routes, and no raw Markdown is dehydrated into
 * SSR HTML. Mermaid diagrams stay interactive via {@link MermaidDiagram}.
 */
export function GuideDoc({ segments }: { segments: readonly GuideSegment[] }) {
  return (
    <Prose>
      {segments.map((segment) =>
        segment.type === "mermaid" ? (
          <MermaidDiagram key={segment.key} source={segment.source} />
        ) : (
          <div
            key={segment.key}
            className="contents"
            dangerouslySetInnerHTML={{ __html: segment.html }}
          />
        ),
      )}
    </Prose>
  );
}
