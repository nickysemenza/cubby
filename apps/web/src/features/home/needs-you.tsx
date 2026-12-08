import { countLabel } from "@cubby/shared/pluralize";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  isMachineryProposal,
  type NeedsYouItem,
  needsYouEntity,
  needsYouQuestion,
  needsYouTriageQueryOptions,
  triageOffer,
  useNeedsYouDecision,
} from "~/features/activity/needs-you-triage";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { formatCount } from "~/lib/number-format";
import { IridescentProposalFrame } from "~/ui/machinery/iridescent-proposal-frame";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import { SunroomSheet } from "~/ui/surfaces/sunroom";

import { TodaySection } from "./home-list";

const TODAY_ROWS = 4;

const needsYouSummaryQueryOptions = () =>
  machinery.needsYou.queryOptions({ summary: true });

export function useNeedsYou() {
  return useQuery(needsYouSummaryQueryOptions());
}

function NeedsYouSection({
  count,
  children,
}: {
  count?: number;
  children: ReactNode;
}) {
  return (
    <TodaySection
      id="today-needs-you"
      title="Needs you"
      count={
        count !== undefined && count > 0 ? (
          <Badge
            variant="signal"
            size="sm"
            radius="full"
            className="font-mono tabular-nums"
          >
            {formatCount(count)}
          </Badge>
        ) : null
      }
      action={<Link to="/work">Work</Link>}
    >
      {children}
    </TodaySection>
  );
}

export function NeedsYouDigest() {
  return (
    <QuerySection
      title="Needs you"
      fallback={
        <NeedsYouSection>
          <output aria-label="Loading Needs you" className="grid gap-2">
            <Skeleton className="h-16 w-full rounded-sheet" />
            <Skeleton className="h-16 w-full rounded-sheet" />
          </output>
        </NeedsYouSection>
      }
      errorFallback={(display) => (
        <NeedsYouSection>
          <SunroomSheet className="p-3">{display}</SunroomSheet>
        </NeedsYouSection>
      )}
    >
      <NeedsYouRows />
    </QuerySection>
  );
}

function NeedsYouRows() {
  const summary = useSuspenseQuery(needsYouSummaryQueryOptions()).data;
  const { data } = useSuspenseQuery(needsYouTriageQueryOptions(TODAY_ROWS));
  const decision = useNeedsYouDecision();
  const rows = data.items.filter(
    (item) => !decision.answered.has(item.cluster.key),
  );
  const later = summary.clusterCount - data.items.length;
  return (
    <NeedsYouSection count={summary.count}>
      {rows.length === 0 ? (
        <SunroomSheet className="px-3.5 py-3 text-sm text-muted-foreground">
          Nothing needs you. Cubby will ask here when it does.
        </SunroomSheet>
      ) : (
        <ul aria-label="Needs you" className="grid gap-2">
          {rows.map((item, index) => (
            <li key={item.cluster.key}>
              <NeedsYouRow
                item={item}
                // Today's one filled action: the oldest question's answer.
                primary={index === 0}
                pending={decision.pendingKey === item.cluster.key}
                onApply={(action) => decision.apply(item, action)}
              />
            </li>
          ))}
        </ul>
      )}
      {later > 0 ? (
        <Link
          to="/work"
          className="px-1 text-xs text-muted-foreground hover:text-foreground hover:underline"
        >
          {formatCount(later)} more in Work
        </Link>
      ) : null}
    </NeedsYouSection>
  );
}

/**
 * One grouped inline-action row. Only an unconfirmed machinery proposal gets
 * the proposal border and a Suggested badge; an open question is a plain
 * sheet.
 */
function NeedsYouRow({
  item,
  primary,
  pending,
  onApply,
}: {
  item: NeedsYouItem;
  primary: boolean;
  pending: boolean;
  onApply: (action: NeedsYouItem["actions"][number]) => void;
}) {
  const entity = needsYouEntity(item);
  const proposal = isMachineryProposal(item);
  const offer = triageOffer(item);
  return (
    <IridescentProposalFrame
      active={proposal}
      innerClassName="flex flex-wrap items-center gap-x-3 gap-y-2 px-3.5 py-2.5"
    >
      <div className="min-w-0 flex-1 basis-64">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {proposal ? (
            <Badge variant="info" size="sm">
              Suggested
            </Badge>
          ) : null}
          <strong className="min-w-0 text-sm font-semibold text-foreground-strong">
            {needsYouQuestion(item)}
          </strong>
        </div>
        <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          {entity ? (
            <EntityRefLink entity={entity} id={item.shortcode} />
          ) : null}
          {item.cluster.count > 1 ? (
            <span>
              and{" "}
              {countLabel(item.cluster.count - 1, "similar record", {
                formatted: true,
              })}
            </span>
          ) : null}
        </div>
      </div>
      <div className="flex max-w-full min-w-0 flex-wrap items-center gap-1.5">
        {offer.actions.map((action, index) => (
          <Button
            key={`${action.channel}:${action.kind}:${action.label}`}
            size="sm"
            variant={primary && index === 0 ? "default" : "outline"}
            disabled={pending}
            onClick={() => onApply(action)}
          >
            {action.label}
          </Button>
        ))}
        <Button
          size="sm"
          variant={offer.actions.length ? "ghost" : "outline"}
          nativeButton={false}
          render={<Link to="/work" search={{ cluster: item.cluster.key }} />}
        >
          {offer.approval
            ? "Review writes"
            : offer.many
              ? `Review ${formatCount(item.cluster.count)}`
              : "Review"}
        </Button>
      </div>
    </IridescentProposalFrame>
  );
}
