import type {
  NeedsYouActionWire,
  NeedsYouDomain,
  NeedsYouQuestionWire,
} from "@cubby/schemas/needs-you";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { Link } from "@tanstack/react-router";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  entityIdentity,
  isBrowserRoutedEntity,
} from "~/entity/entity-identity";
import { DuplicateCompareTable } from "~/entity/machinery/duplicate-compare-table";
import {
  isLikelyDuplicatesCluster,
  LIKELY_DUPLICATES_CLUSTER_KEY,
} from "~/entity/machinery/likely-duplicates-model";
import { useActionLabels } from "~/entity/machinery/needs-you-action-label";
import {
  AiSuggestionNote,
  ComparedRefs,
  comparedRefs,
  isNeedsYouAlert,
  NeedsYouDetail,
  orderedActions,
  UrgencyBadge,
} from "~/entity/machinery/needs-you-parts";
import { inlineActions } from "~/entity/machinery/needs-you-triage";
import { formatCount } from "~/lib/number-format";
import { IconTile } from "~/ui/domain/icon-tile";
import { Button } from "~/ui/primitives/button";
import { domainForEntity } from "~/ui/surfaces/domain-wayfinding";
import { Panel } from "~/ui/surfaces/panel";

/** Renders a `NeedsYouQuestion` (ADR 0036). */
export function NeedsYouCard({
  item,
  domain: scopeDomain,
  primary = false,
  pending = false,
  showClusterReview = true,
  onAnswer,
}: {
  item: NeedsYouQuestionWire;
  domain?: NeedsYouDomain;
  primary?: boolean;
  pending?: boolean;
  showClusterReview?: boolean;
  onAnswer: (action: { id: string }) => void;
}) {
  const labelFor = useActionLabels(item);
  const suggestedId = item.aiSuggestion?.actionId;
  const alert = isNeedsYouAlert(item);
  const shown =
    item.clusterCount > 1 && showClusterReview
      ? inlineActions(item).slice(0, 2)
      : item.kind === "duplicate_or_conflict" ||
          item.actions.some((action) => action.kind === "repair_choice") ||
          !showClusterReview
        ? orderedActions(item)
        : orderedActions(item).slice(0, 3);
  const emphasized = (action: NeedsYouActionWire, index: number) =>
    suggestedId
      ? action.id === suggestedId
      : !item.unrankedActions && (primary || alert) && index === 0;
  const domain = domainForEntity(item.primaryRef.entity);
  const primaryDef = isBrowserRoutedEntity(item.primaryRef.entity)
    ? entityIdentity[item.primaryRef.entity]
    : null;

  const [showAllCandidates, setShowAllCandidates] = useState(false);

  if (isLikelyDuplicatesCluster(item.clusterKey)) {
    return (
      <Panel
        tone="default"
        flush
        className="flex flex-wrap items-center justify-between gap-2 border border-transparent px-3.5 py-3 transition-[border-color,box-shadow] duration-(--brand-motion-fast) ease-cozy hover:border-hairline-strong hover:shadow-xs"
      >
        <div className="min-w-0 flex-1 basis-48">
          <strong className="block text-sm font-semibold text-foreground-strong">
            Likely duplicates
          </strong>
          <span className="text-xs text-muted-foreground tabular-nums">
            {countLabel(item.clusterCount, "match", { formatted: true })}
          </span>
        </div>
        <Button
          size="sm"
          variant={primary ? "default" : "outline"}
          className="rounded-full px-3"
          nativeButton={false}
          render={
            <Link
              to="/work"
              search={{
                cluster: LIKELY_DUPLICATES_CLUSTER_KEY,
                ...(scopeDomain ? { domain: scopeDomain } : {}),
              }}
            />
          }
        >
          Review {formatCount(item.clusterCount)}
        </Button>
      </Panel>
    );
  }

  return (
    <Panel
      tone="default"
      flush
      className="flex flex-col gap-2.5 border border-transparent px-3.5 py-3 transition-[border-color,box-shadow] duration-(--brand-motion-fast) ease-cozy hover:border-hairline-strong hover:shadow-xs"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-1 basis-64 items-start gap-2.5">
          {domain && primaryDef ? (
            <IconTile
              size="sm"
              domain={domain}
              variant="solid"
              aria-hidden="true"
              className="mt-0.5"
            >
              <primaryDef.icon weight="bold" aria-hidden="true" />
            </IconTile>
          ) : null}
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm leading-snug">
              <UrgencyBadge item={item} />
              <strong className="min-w-0 font-semibold text-foreground-strong">
                {item.prompt}
              </strong>
            </div>
            <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              <EntityRefLink
                entity={item.primaryRef.entity}
                id={item.primaryRef.id}
                name={item.primaryRef.label ?? undefined}
              />
              {item.kind === "vendor_sender" ? (
                <>
                  <span
                    data-testid="needs-you-sender-address"
                    className="font-mono text-foreground"
                  >
                    {item.senderAddress}
                  </span>
                  <span aria-hidden="true" className="text-muted-foreground/80">
                    →
                  </span>
                  <EntityRefLink
                    entity={item.secondaryRef.entity}
                    id={item.secondaryRef.id}
                    name={item.secondaryRef.label ?? undefined}
                  />
                </>
              ) : null}
              <ComparedRefs
                refs={comparedRefs(item)}
                showAll={showAllCandidates}
              />
              {item.clusterCount > 1 && showClusterReview ? (
                <span>
                  and{" "}
                  {countLabel(item.clusterCount - 1, "similar record", {
                    formatted: true,
                  })}
                </span>
              ) : null}
            </div>
            <NeedsYouDetail item={item} className="mt-1.5" />
            {item.aiSuggestion ? (
              <AiSuggestionNote
                className="mt-1.5"
                suggestion={item.aiSuggestion}
                actions={item.actions}
                labelFor={labelFor}
              />
            ) : null}
          </div>
        </div>

        <div className="flex max-w-full min-w-0 flex-wrap items-center gap-1.5">
          {shown.map((action, index) => (
            <span
              key={action.id}
              className="inline-flex max-w-full min-w-0 items-center gap-1.5"
            >
              <Button
                size="sm"
                variant={emphasized(action, index) ? "default" : "outline"}
                disabled={pending}
                data-suggested={action.id === suggestedId ? "true" : undefined}
                className="rounded-full px-3"
                onClick={() => onAnswer(action)}
              >
                {labelFor(action)}
              </Button>
              {action.ref ? (
                <EntityRefLink
                  entity={action.ref.entity}
                  id={action.ref.id}
                  name={action.ref.label ?? undefined}
                />
              ) : null}
            </span>
          ))}
          {showClusterReview ? (
            <Button
              size="sm"
              variant={shown.length ? "ghost" : "outline"}
              className="rounded-full px-3"
              nativeButton={false}
              render={
                <Link
                  to="/work"
                  search={{
                    cluster: item.clusterKey,
                    ...(scopeDomain ? { domain: scopeDomain } : {}),
                  }}
                />
              }
            >
              {item.clusterCount > 1
                ? `Review ${formatCount(item.clusterCount)}`
                : "Review"}
            </Button>
          ) : null}
        </div>
      </div>
      {!showClusterReview ? (
        <DuplicateCompareTable
          item={item}
          showHeaders={false}
          showAllCandidates={showAllCandidates}
          onShowAllCandidates={() => setShowAllCandidates(true)}
        />
      ) : null}
    </Panel>
  );
}
