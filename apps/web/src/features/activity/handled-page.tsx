import { auditEntitySchema } from "@cubby/schemas/audit";
import {
  WAYFINDING_DOMAINS,
  WAYFINDING_DOMAIN_PRESENTATION,
  type WayfindingDomain,
} from "@cubby/schemas/entity-definitions/definition";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { useState } from "react";

import { AuditLogList } from "~/entity/audit-log/audit-log-list";
import { Page } from "~/entity/page/page";
import { FindSuggestionsDialog } from "~/entity/suggestions/find-suggestions-dialog";
import { AutomaticChanges } from "~/entity/suggestions/queue/automatic-changes";
import { PendingSuggestions } from "~/entity/suggestions/queue/pending-suggestions";
import { ScopeChips } from "~/entity/suggestions/queue/scope-chips";
import { parseRecordParam } from "~/entity/suggestions/queue/suggestions-search";
import {
  SweepStatusLine,
  useRunningSweep,
} from "~/entity/suggestions/queue/sweep-status";
import { formatInstant } from "~/lib/date-format";
import { Picker } from "~/ui/forms/picker";
import { RemoveButton } from "~/ui/forms/remove-button";
import { Button } from "~/ui/primitives/button";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { type HandledSearch, wayfindingDomain } from "./handled-search";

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
  { value: "all", label: "Everyone" },
  { value: "cubby", label: "Cubby" },
];

/**
 * One receipts log by household day: what people, agents and Cubby changed.
 * An explicit record, family, Run or Sweep scope opens that scope's pending
 * Suggestions instead.
 */
export function HandledPage({
  search,
  onSearch,
}: {
  search: HandledSearch;
  onSearch: (patch: Partial<HandledSearch>, replace?: boolean) => void;
}) {
  const [finding, setFinding] = useState(false);
  const runningSweep = useRunningSweep(!search.sweep);
  const sweep = search.sweep ?? runningSweep;
  const cubbyOnly =
    search.status === "automatic" ||
    search.status === "applied_automatically" ||
    Boolean(search.auditFamily);
  const scoped =
    !cubbyOnly &&
    Boolean(search.record || search.family || search.runId || search.sweep);
  const recordCode = parseRecordParam(search.record)?.code;
  const domainKinds = search.domain ? kindsOn(search.domain) : undefined;
  return (
    <Page
      variant="list"
      title={scoped ? "Pending suggestions" : "Handled"}
      layout="full"
      bodyGutter="standard"
      actions={
        // Opens the "Find suggestions" dialog, whose own button starts the
        // Sweep. No ellipsis: in Cubby a trailing "…" marks work in progress.
        <Button variant="outline" onClick={() => setFinding(true)}>
          Find suggestions
        </Button>
      }
    >
      <FindSuggestionsDialog
        open={finding}
        onOpenChange={setFinding}
        onStarted={(runId) => onSearch({ sweep: runId, status: undefined })}
      />
      <Stack gap="sm">
        {sweep ? <SweepStatusLine key={sweep} runId={sweep} /> : null}
        <ScopeChips
          record={search.record}
          onClear={() => onSearch({ record: undefined })}
        />
        {search.since ? (
          <SinceChip
            since={search.since}
            onClear={() => onSearch({ since: undefined }, true)}
          />
        ) : null}
        {scoped ? (
          <PendingSuggestions key={JSON.stringify(search)} search={search} />
        ) : (
          <>
            <Row gap="sm" align="center" wrap>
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
                      : { status: undefined, auditFamily: undefined },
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
              <AutomaticChanges
                key={search.auditFamily ?? "all"}
                auditFamily={search.auditFamily}
                record={recordCode}
              />
            ) : (
              <AuditLogList
                key={`${search.domain ?? ""}:${search.entityKind ?? ""}`}
                showEntityLink
                entityKind={search.entityKind}
                entityKinds={search.entityKind ? undefined : domainKinds}
                entityId={recordCode}
              />
            )}
          </>
        )}
      </Stack>
    </Page>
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
