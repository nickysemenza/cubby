import type {
  NeedsYouActionWire,
  NeedsYouQuestionWire,
} from "@cubby/schemas/needs-you";
import { countLabel } from "@cubby/shared/pluralize";
import { Link } from "@tanstack/react-router";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCount } from "~/lib/number-format";
import { Button } from "~/ui/primitives/button";
import { SunroomSheet } from "~/ui/surfaces/sunroom";

/**
 * Renders one strict-contract `NeedsYouQuestion` (ADR 0036):
 * - Always renders `primaryRef` as an `<EntityRefLink />` pill.
 * - For `duplicate_or_conflict`, always renders `secondaryRef` side by side so
 *   both compared records are inspectable before deciding.
 * - Keys every candidate action by its unique `action.id`.
 */
export function NeedsYouCard({
  item,
  primary = false,
  pending = false,
  showClusterReview = true,
  onAnswer,
}: {
  item: NeedsYouQuestionWire;
  primary?: boolean;
  pending?: boolean;
  showClusterReview?: boolean;
  onAnswer: (action: NeedsYouActionWire) => void;
}) {
  const inlineActions =
    item.clusterCount > 1 && showClusterReview
      ? item.actions.filter((a) => a.standing).slice(0, 2)
      : item.actions.slice(0, 3);

  return (
    <SunroomSheet className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3.5 py-2.5">
      <div className="min-w-0 flex-1 basis-64">
        <div className="min-w-0 text-sm leading-snug">
          <strong className="align-middle font-semibold text-foreground-strong">
            {item.prompt}
          </strong>
        </div>
        <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <EntityRefLink
            entity={item.primaryRef.entity}
            id={item.primaryRef.id}
            name={item.primaryRef.label ?? undefined}
          />
          {item.kind === "duplicate_or_conflict" ? (
            <>
              <span aria-hidden="true" className="text-muted-foreground/80">
                vs
              </span>
              <EntityRefLink
                entity={item.secondaryRef.entity}
                id={item.secondaryRef.id}
                name={item.secondaryRef.label ?? undefined}
              />
            </>
          ) : null}
          {item.clusterCount > 1 && showClusterReview ? (
            <span>
              and{" "}
              {countLabel(item.clusterCount - 1, "similar record", {
                formatted: true,
              })}
            </span>
          ) : null}
        </div>
      </div>

      <div className="flex max-w-full min-w-0 flex-wrap items-center gap-1.5">
        {inlineActions.map((action, index) => (
          <Button
            key={action.id}
            size="sm"
            variant={primary && index === 0 ? "default" : "outline"}
            disabled={pending}
            onClick={() => onAnswer(action)}
          >
            {action.label}
          </Button>
        ))}
        {showClusterReview ? (
          <Button
            size="sm"
            variant={inlineActions.length ? "ghost" : "outline"}
            nativeButton={false}
            render={<Link to="/work" search={{ cluster: item.clusterKey }} />}
          >
            {item.clusterCount > 1
              ? `Review ${formatCount(item.clusterCount)}`
              : "Review"}
          </Button>
        ) : null}
      </div>
    </SunroomSheet>
  );
}
