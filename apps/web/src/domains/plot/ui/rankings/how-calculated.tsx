import { useId, useState, type ReactNode } from "react";

import { Button } from "~/ui/primitives/button";

export interface RankingHowCalculatedEntry {
  term: string;
  detail: ReactNode;
}

/**
 * Accessible Orchard "How calculated" disclosure for ranking reports
 * (uses Button + aria-expanded instead of native `<details>`).
 */
export function RankingHowCalculated({
  entries,
  exclusions,
}: {
  entries: readonly RankingHowCalculatedEntry[];
  exclusions: readonly string[];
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
          className="mt-2 grid gap-2.5 rounded-well bg-well p-3 text-xs sm:grid-cols-2"
        >
          {entries.map((entry) => (
            <div key={entry.term}>
              <dt className="font-medium text-foreground-strong">
                {entry.term}
              </dt>
              <dd className="mt-0.5 text-muted-foreground">{entry.detail}</dd>
            </div>
          ))}
          {exclusions.length > 0 ? (
            <div className="sm:col-span-2">
              <dt className="font-medium text-foreground-strong">Exclusions</dt>
              <dd className="mt-0.5 text-muted-foreground">
                <ul className="list-disc space-y-0.5 pl-4">
                  {exclusions.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </dd>
            </div>
          ) : null}
        </dl>
      ) : null}
    </div>
  );
}
