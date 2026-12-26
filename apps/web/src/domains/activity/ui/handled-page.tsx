import { auditEntitySchema } from "@cubby/schemas/audit";
import {
  WAYFINDING_DOMAINS,
  WAYFINDING_DOMAIN_PRESENTATION,
  type WayfindingDomain,
} from "@cubby/schemas/entity-definitions/definition-constants";
import { entityRoster } from "@cubby/schemas/entity-roster";
import type { OrderScope } from "@cubby/schemas/values/filter";
import { useState } from "react";

import {
  useHouseholdPulse,
  useMarkActivitySeen,
} from "~/domains/home/ui/household-pulse";
import {
  AuditLogList,
  type AuditLogSession,
} from "~/entity/audit-log/audit-log-list";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { OrderScopePicker } from "~/entity/components/order-scope-picker";
import { Page } from "~/entity/page/page";
import { FindSuggestionsDialog } from "~/entity/suggestions/find-suggestions-dialog";
import {
  SweepStatusLine,
  useRunningSweep,
} from "~/entity/suggestions/sweep-status";
import { formatInstant } from "~/lib/date-format";
import { Picker } from "~/ui/forms/picker";
import { RemoveButton } from "~/ui/forms/remove-button";
import { Button } from "~/ui/primitives/button";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  type HandledSearch,
  parseRecordParam,
  wayfindingDomain,
} from "./handled-search";

const kindsOn = (domain: WayfindingDomain | undefined) =>
  auditEntitySchema.options.filter(
    (kind) => !domain || entityRoster[kind].domain === domain,
  );

const DOMAIN_OPTIONS = WAYFINDING_DOMAINS.filter(
  (domain) => kindsOn(domain).length > 0,
).map((domain) => ({
  value: domain,
  label: WAYFINDING_DOMAIN_PRESENTATION[domain].label,
}));

const WHO_OPTIONS = [
  { value: "all", label: "All writers" },
  { value: "cubby", label: "Cubby" },
];

/** One receipts log by household day: what people, agents and Cubby changed. */
export function HandledPage({
  search,
  onSearch,
  session,
}: {
  search: HandledSearch;
  onSearch: (patch: Partial<HandledSearch>, replace?: boolean) => void;
  /** Auth state override for browser tests. */
  session?: AuditLogSession;
}) {
  const [finding, setFinding] = useState(false);
  const runningSweep = useRunningSweep(!search.sweep);
  const sweep = search.sweep ?? runningSweep;
  const cubbyOnly =
    search.status === "automatic" || search.status === "applied_automatically";
  const record = parseRecordParam(search.record);
  const recordCode = record?.code;
  const orders: OrderScope = search.orders ?? "mine";
  const scopedOrders = recordCode ? undefined : orders;
  const domainKinds = search.domain ? kindsOn(search.domain) : undefined;
  const pulse = useHouseholdPulse();
  const fresh =
    pulse.data?.data?.handledDigest.items.reduce(
      (sum, item) => sum + item.sinceLastSeenCount,
      0,
    ) ?? 0;
  const markCaughtUp = useMarkActivitySeen({
    onSuccess: () => {
      if (search.since) onSearch({ since: undefined }, true);
    },
  });
  return (
    <Page
      variant="list"
      title="Changes"
      layout="full"
      bodyGutter="standard"
      actions={
        <>
          {fresh > 0 || search.since ? (
            <Button
              variant="outline"
              disabled={markCaughtUp.isPending}
              onClick={() => markCaughtUp.mutate()}
            >
              {markCaughtUp.isPending ? "Marking…" : "Mark caught up"}
            </Button>
          ) : null}
          {/* Opens the "Find suggestions" dialog, whose own button starts the
              Sweep. No ellipsis: in Cubby a trailing "…" marks work in progress. */}
          <Button variant="outline" onClick={() => setFinding(true)}>
            Find suggestions
          </Button>
        </>
      }
    >
      <FindSuggestionsDialog
        open={finding}
        onOpenChange={setFinding}
        onStarted={(runId) => onSearch({ sweep: runId, status: undefined })}
      />
      <Stack gap="sm">
        {sweep ? <SweepStatusLine key={sweep} runId={sweep} /> : null}
        {record ? (
          <RecordChip
            entity={record.entity}
            code={record.code}
            onClear={() => onSearch({ record: undefined })}
          />
        ) : null}
        {search.since ? (
          <SinceChip
            since={search.since}
            onClear={() => onSearch({ since: undefined }, true)}
          />
        ) : null}
        <Row gap="sm" align="center" wrap>
          {recordCode ? null : (
            <OrderScopePicker
              value={orders}
              onValueChange={(next) =>
                onSearch({ orders: next === "mine" ? undefined : next }, true)
              }
            />
          )}
          <Picker
            mode="segmented"
            label="Changed by"
            compact
            options={WHO_OPTIONS}
            value={cubbyOnly ? "cubby" : "all"}
            onValueChange={(value) =>
              onSearch(
                value === "cubby"
                  ? { status: "automatic" }
                  : { status: undefined },
                true,
              )
            }
          />
          {cubbyOnly ? null : (
            <>
              <Picker
                mode="choose"
                label="Domain"
                placeholder="All domains"
                clearable
                options={DOMAIN_OPTIONS}
                value={search.domain ?? null}
                onValueChange={(value) =>
                  onSearch(
                    {
                      domain: wayfindingDomain.safeParse(value).data,
                      entityKind: undefined,
                    },
                    true,
                  )
                }
                className="w-40"
              />
              <Picker
                mode="choose"
                label="Record kind"
                placeholder="All records"
                clearable
                options={kindsOn(search.domain).map((kind) => ({
                  value: kind,
                  label: entityRoster[kind].plural,
                }))}
                value={search.entityKind ?? null}
                onValueChange={(value) =>
                  onSearch(
                    { entityKind: auditEntitySchema.safeParse(value).data },
                    true,
                  )
                }
                className="w-44"
              />
            </>
          )}
        </Row>
        {cubbyOnly ? (
          <AuditLogList
            cubbyChanges
            channel="system"
            orders={scopedOrders}
            createdAtFrom={search.since}
            showEntityLink
            entityId={recordCode}
            session={session}
          />
        ) : (
          <AuditLogList
            key={`${search.domain ?? ""}:${search.entityKind ?? ""}`}
            showEntityLink
            entityKind={search.entityKind}
            entityKinds={search.entityKind ? undefined : domainKinds}
            entityId={recordCode}
            orders={scopedOrders}
            createdAtFrom={search.since}
            session={session}
          />
        )}
      </Stack>
    </Page>
  );
}

/** The record the log is scoped to, removable. */
function RecordChip({
  entity,
  code,
  onClear,
}: {
  entity: NonNullable<ReturnType<typeof parseRecordParam>>["entity"];
  code: string;
  onClear: () => void;
}) {
  return (
    <span className="inline-flex w-fit items-center gap-1 rounded-md border bg-card px-1.5 py-0.5 text-xs">
      <span className="text-muted-foreground">Record</span>
      <EntityRefLink entity={entity} id={code} />
      <RemoveButton
        type="button"
        aria-label="Clear record scope"
        onClick={onClear}
        className="rounded-sm text-muted-foreground"
      />
    </span>
  );
}

/** Today's "View all" names where its receipts count from. */
function SinceChip({ since, onClear }: { since: string; onClear: () => void }) {
  return (
    <span className="inline-flex w-fit items-center gap-1 rounded-md border bg-card px-1.5 py-0.5 text-xs">
      <span className="text-muted-foreground">Since</span>
      <time
        dateTime={since}
        title={formatInstant(since, "timestampExact")}
        className="font-mono tabular-nums"
      >
        {formatInstant(since, "monthDayTime")}
      </time>
      <RemoveButton
        type="button"
        aria-label="Clear since filter"
        onClick={onClear}
        className="rounded-sm text-muted-foreground"
      />
    </span>
  );
}
