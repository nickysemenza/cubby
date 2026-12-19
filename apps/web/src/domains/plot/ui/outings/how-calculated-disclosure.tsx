import type { HowCalculated } from "@cubby/schemas/plot";
import type { ReactNode } from "react";

import { Panel } from "~/ui/surfaces/panel";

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

/**
 * Compact Orchard stat strip for report takeaways: flat Sheet hairline strip
 * with regular-weight SF Mono figures (never bolded KPI cards).
 */
export function OutingStatStrip({
  items,
}: {
  items: readonly { label: string; value: ReactNode; detail?: ReactNode }[];
}) {
  return (
    <Panel tone="default" flush className="p-3">
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-6">
        {items.map((item) => (
          <div key={item.label} className="min-w-0">
            <dt className="truncate text-2xs font-medium text-muted-foreground">
              {item.label}
            </dt>
            <dd className="mt-0.5 font-mono text-lg font-normal text-foreground-strong tabular-nums">
              {item.value}
            </dd>
            {item.detail ? (
              <p className="mt-0.5 text-2xs leading-snug text-muted-foreground">
                {item.detail}
              </p>
            ) : null}
          </div>
        ))}
      </dl>
    </Panel>
  );
}
