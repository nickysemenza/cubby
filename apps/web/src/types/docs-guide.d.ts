import type { GuideSegment } from "~/domains/docs/guide-segments";

declare module "*.md?cubby-guide" {
  const segments: readonly GuideSegment[];
  export default segments;
}
