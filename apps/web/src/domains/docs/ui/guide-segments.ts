export type GuideSegment =
  | { readonly key: string; readonly type: "html"; readonly html: string }
  | { readonly key: string; readonly type: "mermaid"; readonly source: string };
