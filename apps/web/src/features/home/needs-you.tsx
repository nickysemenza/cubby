import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import type { ReactNode } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  isMachineryProposal,
  type NeedsYouItem,
  needsYouEntity,
  needsYouQuestion,
  needsYouSource,
  needsYouTriageQueryOptions,
  triageOffer,
  useNeedsYouDecision,
} from "~/features/activity/needs-you-triage";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { formatCount } from "~/lib/number-format";
import { IridescentProposalFrame } from "~/ui/machinery/iridescent-proposal-frame";
import { Button } from "~/ui/primitives/button";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import {
  SunroomSheet,
  Tray,
  TrayHeader,
  TrayTitle,
} from "~/ui/surfaces/sunroom";

const TODAY_ROWS = 4;

const needsYouSummaryQueryOptions = () =>
  machinery.needsYou.queryOptions({ summary: true });

export function useNeedsYou() {
  return useQuery(needsYouSummaryQueryOptions());
}

function NeedsYouTray({
  count,
  children,
}: {
  count?: number;
  children: ReactNode;
}) {
  return (
    <Tray aria-labelledby="today-needs-you">
      <TrayHeader>
        <TrayTitle id="today-needs-you">
          Needs you
          {count !== undefined && count > 0 ? (
            <span className="rounded-full bg-signal px-2 font-mono text-xs leading-5 font-semibold text-signal-ink tabular-nums">
              {formatCount(count)}
            </span>
          ) : null}
          <span className="text-xs font-normal text-muted-foreground">
            · Inline triage
          </span>
        </TrayTitle>
        <Button
          size="sm"
          variant="ghost"
          nativeButton={false}
          render={<Link to="/work" />}
        >
          Open triage deck →
        </Button>
      </TrayHeader>
      {children}
    </Tray>
  );
}

export function NeedsYouDigest() {
  return (
    <QuerySection
      title="Needs you"
      fallback={
        <NeedsYouTray>
          <output aria-label="Loading Needs you" className="grid gap-2">
            <Skeleton className="h-16 w-full rounded-sheet" />
            <Skeleton className="h-16 w-full rounded-sheet" />
          </output>
        </NeedsYouTray>
      }
      errorFallback={(display) => (
        <NeedsYouTray>
          <SunroomSheet className="p-3">{display}</SunroomSheet>
        </NeedsYouTray>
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
    <NeedsYouTray count={summary.count}>
      {rows.length === 0 ? (
        <SunroomSheet className="px-3.5 py-3 text-sm text-muted-foreground">
          Nothing needs you. Cubby will ask here when it does.
        </SunroomSheet>
      ) : (
        <ul aria-label="Needs you" className="grid gap-2">
          {rows.map((item) => (
            <li key={item.cluster.key}>
              <NeedsYouRow
                item={item}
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
          {formatCount(later)} more waiting in Work
        </Link>
      ) : null}
    </NeedsYouTray>
  );
}

/**
 * One grouped inline-action row. Only an unconfirmed machinery proposal gets
 * the iridescent hairline; an open question is a plain sheet.
 */
function NeedsYouRow({
  item,
  pending,
  onApply,
}: {
  item: NeedsYouItem;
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
            <span className="rounded-full bg-link-surface px-1.5 text-2xs leading-4 font-semibold text-link">
              <span aria-hidden="true">✦ </span>Cubby proposes
            </span>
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
            <span className="font-mono tabular-nums">
              +{formatCount(item.cluster.count - 1)} like it
            </span>
          ) : null}
          <span>{needsYouSource(item)}</span>
        </div>
      </div>
      <div className="flex max-w-full min-w-0 flex-wrap items-center gap-1.5">
        {offer.actions.map((action, index) => (
          <Button
            key={`${action.channel}:${action.kind}:${action.label}`}
            size="sm"
            variant={index === 0 ? "default" : "outline"}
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
          className={cn(offer.actions.length === 0 && "font-semibold")}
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
