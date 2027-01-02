import { countLabel } from "@cubby/schemas/values/pluralize";

import { Description } from "~/ui/primitives/description";

export function LabelSummary({
  labelCount,
  skip,
  labelsPerSheet,
}: {
  labelCount: number;
  skip: number;
  labelsPerSheet: number;
}) {
  const totalSlots = labelCount + skip;
  const pages = Math.ceil(totalSlots / labelsPerSheet);
  return (
    <Description className="tabular-nums">
      {countLabel(labelCount, "label", { formatted: true })},{" "}
      {countLabel(pages, "page", { formatted: true })}
    </Description>
  );
}
