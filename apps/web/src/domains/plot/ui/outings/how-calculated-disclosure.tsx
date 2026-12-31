import type { HowCalculated } from "@cubby/schemas/plot";

import { CalculationDisclosure } from "../calculation-disclosure";

export function HowCalculatedDisclosure({ info }: { info: HowCalculated }) {
  return (
    <CalculationDisclosure
      entries={[
        { term: "Formula", detail: info.formula },
        { term: "Date basis", detail: info.dateBasis },
        {
          term: "Source",
          detail: <span className="font-mono text-2xs">{info.source}</span>,
        },
      ]}
      exclusions={info.exclusions}
    />
  );
}
