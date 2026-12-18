import type { HowCalculated } from "@cubby/schemas/plot";
import { useId, useState, type ReactNode } from "react";

import { Button } from "~/ui/primitives/button";
import { Panel } from "~/ui/surfaces/panel";

/**
 * Accessible Orchard "How calculated" disclosure (uses Button + aria-expanded
 * instead of native `<details>` per Cubby UI rules).
 */
export function HowCalculatedDisclosure({
  info,
}: {
  info: HowCalculated;
}) {
  const [open, setOpen] = useState(false);
  const contentId = useId();

  return (
    <div className="border-t border-border pt-2.5">
      <Button
        type="button"
        size="xs"
        variant="ghost"
        aria-expanded={open}
        aria-controls={contentId}
        onClick={() => setOpen((prev) => !prev)}
        className="px-1.5 text-muted-foreground hover:text-foreground"
      >
        {open ? "Hide how calculated" : "How calculated"}
      </Button>
      {open ? (
        <dl
          id={contentId}
          className="mt-2 grid gap-2 rounded-well bg-well p-3 text-xs sm:grid-cols-2"
        >
          <div>
            <dt className="font-medium text-foreground-strong">Formula</dt>
            <dd className="mt-0.5 text-muted-foreground">{info.formula}</dd>
          </div>
          <div>
            <dt className="font-medium text-foreground-strong">Date basis</dt>
            <dd className="mt-0.5 text-muted-foreground">{info.dateBasis}</dd>
          </div>
          <div>
            <dt className="font-medium text-foreground-strong">Source</dt>
            <dd className="mt-0.5 font-mono text-2xs text-muted-foreground">
              {info.source}
            </dd>
          </div>
          <div>
            <dt className="font-medium text-foreground-strong">Exclusions</dt>
            <dd className="mt-0.5 text-muted-foreground">
              <ul className="list-disc space-y-0.5 pl-4">
                {info.exclusions.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </dd>
          </div>
        </dl>
      ) : null}
    </div>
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
              <p className="mt-0.5 truncate text-2xs text-muted-foreground">
                {item.detail}
              </p>
            ) : null}
          </div>
        ))}
      </dl>
    </Panel>
  );
}
