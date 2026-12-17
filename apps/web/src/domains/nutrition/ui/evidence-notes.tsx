import { TIER1_NUTRIENTS } from "@cubby/schemas/usda-food";

import type { productEvidence } from "~/lib/label-nutrition";
import { trimAmount } from "~/lib/nutrition-format";

export function EvidenceNotes({
  evidence,
}: {
  evidence: ReturnType<typeof productEvidence>;
}) {
  const { supplements, differences } = evidence;
  return (
    <>
      {supplements.length
        ? `Estimated from the verified USDA match for ${supplements.map((key) => TIER1_NUTRIENTS[key].displayName).join(", ")}. Printed label values take priority.`
        : "Only package label nutrients were used."}
      {differences.map(({ key, label, usda }) => {
        const { displayName, unit } = TIER1_NUTRIENTS[key];
        return (
          <span key={key} className="block">
            {displayName} per 100 g · label {trimAmount(label)}{" "}
            {unit === "UG" ? "µg" : unit.toLowerCase()} used · USDA{" "}
            {trimAmount(usda)} {unit === "UG" ? "µg" : unit.toLowerCase()}
          </span>
        );
      })}
    </>
  );
}
