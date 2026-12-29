import { financialTransactionKind } from "@cubby/schemas/financial-transaction-fields";
import {
  standingRuleDomainSchema,
  standingRuleStatusSchema,
  type StandingRuleCluster,
  type StandingRuleDomain,
  type StandingRuleMatch,
  type StandingRuleOutcome,
  type StandingRuleRecord,
  type StandingRuleStatus,
} from "@cubby/schemas/standing-rule";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { sentenceCase } from "@cubby/schemas/values/text-case";
import { useMutation, useQuery } from "@tanstack/react-query";
import { cn } from "cn";
import { useId, useRef, useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  AiConfidenceBadge,
  RuleCode,
} from "~/entity/machinery/needs-you-parts";
import { Picker } from "~/entity/picker/picker";
import { standingRules } from "~/integrations/tanstack-query/generated/domains/standingRules.gen";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { Badge, type BadgeVariant } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { showErrorToast } from "~/ui/primitives/error-details";
import { QueryError } from "~/ui/primitives/error-display";
import { Input } from "~/ui/primitives/input";
import { Skeleton } from "~/ui/primitives/skeleton";
import { ConfirmDialog } from "~/ui/surfaces/confirm-dialog";

const DOMAIN_LABELS: Record<StandingRuleDomain, string> = {
  finance: "Finance",
  email: "Email",
  purchase: "Purchase",
};

const STATUS_LABELS: Record<StandingRuleStatus, string> = {
  proposed: "Proposed",
  active: "Active",
  disabled: "Disabled",
};

const STATUS_TONES: Record<StandingRuleStatus, BadgeVariant> = {
  proposed: "signal",
  active: "positive",
  disabled: "secondary",
};

const PATTERN_VERBS = {
  exact: "is",
  contains: "contains",
  regex: "matches",
} as const;

/** `descriptor contains "corner cafe" · outflow`. */
function ruleMatchSummary(match: StandingRuleMatch): string {
  switch (match.domain) {
    case "finance":
      return [
        `${match.field} ${PATTERN_VERBS[match.patternKind]} “${match.pattern}”`,
        match.direction === "either" ? null : match.direction,
        match.accountId ? "one account" : null,
        match.accountKind
          ? `${sentenceCase(match.accountKind)} accounts`
          : null,
        match.source ? `from ${match.source}` : null,
      ]
        .filter(Boolean)
        .join(" · ");
    case "email":
      return (
        [
          match.senderDomain ? `from ${match.senderDomain}` : null,
          match.subjectPattern
            ? `subject ${PATTERN_VERBS[match.patternKind]} “${match.subjectPattern}”`
            : null,
          match.classification
            ? `classified ${sentenceCase(match.classification)}`
            : null,
        ]
          .filter(Boolean)
          .join(" · ") || "every email"
      );
    case "purchase":
      return (
        [
          match.vendorId ? "one vendor" : null,
          match.merchantPattern
            ? `merchant ${PATTERN_VERBS[match.patternKind]} “${match.merchantPattern}”`
            : null,
        ]
          .filter(Boolean)
          .join(" · ") || "every purchase"
      );
  }
}

/** `Account transfer`, or `Ignored (not a purchase)`. */
function ruleOutcomeSummary(outcome: StandingRuleOutcome): string {
  switch (outcome.domain) {
    case "finance":
      return (
        [
          outcome.disposition === "ignored"
            ? `Ignored${outcome.dispositionReason ? ` (${sentenceCase(outcome.dispositionReason).toLowerCase()})` : ""}`
            : null,
          outcome.kind ? sentenceCase(outcome.kind) : null,
          outcome.spendingCategoryId ? "sets spending category" : null,
        ]
          .filter(Boolean)
          .join(" · ") || "No change"
      );
    case "email":
      return sentenceCase(outcome.action);
    case "purchase":
      return outcome.spendingCategoryId
        ? "Sets spending category"
        : (outcome.note ?? "No change");
  }
}

/** Single-choice filter pills: `All`, then each option. */
function FilterPills<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T | null;
  options: readonly { value: T; label: string }[];
  onChange: (value: T | null) => void;
}) {
  const choices = [{ value: null, label: "All" }, ...options];
  return (
    <fieldset
      aria-label={label}
      className="m-0 flex flex-wrap items-center gap-1 border-0 p-0"
    >
      {choices.map((choice) => {
        const active = choice.value === value;
        return (
          <button
            key={choice.value ?? "all"}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(choice.value)}
            className={cn(
              "inline-flex h-6 items-center rounded-sm border px-2 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-primary",
              active
                ? "border-primary/50 bg-primary/10 text-foreground"
                : "border-border bg-sheet text-muted-foreground hover:bg-well hover:text-foreground",
            )}
          >
            {choice.label}
          </button>
        );
      })}
    </fieldset>
  );
}

const DOMAIN_OPTIONS = standingRuleDomainSchema.options.map((value) => ({
  value,
  label: DOMAIN_LABELS[value],
}));
const STATUS_OPTIONS = standingRuleStatusSchema.options.map((value) => ({
  value,
  label: STATUS_LABELS[value],
}));

/** Approve, enable, disable and delete for standing rules, with one toast each. */
function useRuleActions() {
  const approve = useMutation(standingRules.approve.mutationOptions());
  const update = useMutation(standingRules.update.mutationOptions());
  const remove = useMutation(standingRules.delete.mutationOptions());
  const [pendingId, setPendingId] = useState<string | null>(null);
  const inFlight = useRef(false);
  const run = async (rule: StandingRuleRecord, action: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPendingId(rule.id);
    try {
      await action();
    } finally {
      inFlight.current = false;
      setPendingId(null);
    }
  };
  return {
    pendingId,
    removing: remove.isPending,
    approve: (rule: StandingRuleRecord) =>
      run(rule, async () => {
        try {
          const saved = await approve.mutateAsync({ id: rule.shortcode });
          toast.success(`Approved ${saved.label}; it applies from now on.`);
        } catch (error) {
          showErrorToast(error, "Couldn't approve rule");
        }
      }),
    setStatus: (rule: StandingRuleRecord, status: "active" | "disabled") =>
      run(rule, async () => {
        try {
          const saved = await update.mutateAsync({
            id: rule.shortcode,
            status,
          });
          toast.success(
            status === "active"
              ? `Enabled ${saved.label}.`
              : `Disabled ${saved.label}.`,
          );
        } catch (error) {
          showErrorToast(error, "Couldn't change rule");
        }
      }),
    remove: (rule: StandingRuleRecord, onSettled: () => void) =>
      run(rule, async () => {
        try {
          const result = await remove.mutateAsync({ id: rule.shortcode });
          toast.success(
            result.deleted ? `Deleted ${rule.label}.` : "Already deleted.",
          );
        } catch (error) {
          showErrorToast(error, "Couldn't delete rule");
        } finally {
          onSettled();
        }
      }),
  };
}

/** `AI · 92%` for an AI-authored rule, `Member` otherwise. */
function RuleSource({ rule }: { rule: StandingRuleRecord }) {
  return rule.source === "ai" && rule.confidence !== null ? (
    <AiConfidenceBadge confidence={rule.confidence} />
  ) : (
    <Badge variant="outline" size="sm" radius="full">
      {rule.source === "ai" ? "AI" : "Member"}
    </Badge>
  );
}

/**
 * Standing rules as rows: label, code, domain, status and source, what they
 * match and do, how often they fired, and one-click approve, enable or
 * disable, and delete (confirmed).
 */
function TriageRuleRows({
  rules,
  label,
  showDomain = true,
}: {
  rules: readonly StandingRuleRecord[];
  label: string;
  showDomain?: boolean;
}) {
  const actions = useRuleActions();
  const [confirming, setConfirming] = useState<StandingRuleRecord | null>(null);
  return (
    <>
      <RecordList aria-label={label}>
        {rules.map((rule) => {
          return (
            <RecordRow
              key={rule.id}
              stacked
              clip={false}
              primary={
                <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span className="min-w-0 font-medium text-foreground-strong">
                    {rule.label}
                  </span>
                  <RuleCode code={rule.shortcode} />
                  {showDomain ? (
                    <Badge variant="outline" size="sm">
                      {DOMAIN_LABELS[rule.domain]}
                    </Badge>
                  ) : null}
                  <Badge variant={STATUS_TONES[rule.status]} size="sm">
                    {STATUS_LABELS[rule.status]}
                  </Badge>
                  <RuleSource rule={rule} />
                </span>
              }
              secondary={
                <div className="grid gap-0.5 break-words">
                  <p>
                    {ruleMatchSummary(rule.match)}
                    <span aria-hidden="true"> → </span>
                    <span className="sr-only"> sets </span>
                    <span className="text-foreground">
                      {ruleOutcomeSummary(rule.outcome)}
                    </span>
                  </p>
                  <p className="tabular-nums">
                    {countLabel(rule.hitCount, "hit", { formatted: true })}
                    {rule.lastMatchedAt ? (
                      <>
                        {" · last "}
                        <DateDisplay timestamp={rule.lastMatchedAt} />
                      </>
                    ) : null}
                  </p>
                </div>
              }
              actions={
                <span className="flex flex-wrap items-center gap-1.5">
                  {rule.status === "proposed" ? (
                    <Button
                      size="sm"
                      disabled={actions.pendingId !== null}
                      aria-label={`Approve ${rule.label}`}
                      onClick={() => actions.approve(rule)}
                    >
                      Approve
                    </Button>
                  ) : null}
                  {rule.status === "disabled" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={actions.pendingId !== null}
                      aria-label={`Enable ${rule.label}`}
                      onClick={() => actions.setStatus(rule, "active")}
                    >
                      Enable
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={actions.pendingId !== null}
                      aria-label={`Disable ${rule.label}`}
                      onClick={() => actions.setStatus(rule, "disabled")}
                    >
                      Disable
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={actions.pendingId !== null}
                    aria-label={`Delete ${rule.label}`}
                    onClick={() => setConfirming(rule)}
                  >
                    Delete
                  </Button>
                </span>
              }
            />
          );
        })}
      </RecordList>
      <ConfirmDialog
        irreversible
        title="Delete this standing rule?"
        description={
          <>
            {confirming
              ? `${confirming.label}: ${ruleMatchSummary(confirming.match)}. `
              : null}
            Outcomes it already produced stay recorded; matching rows will ask
            again.
          </>
        }
        action="Delete rule"
        pendingAction="Deleting…"
        pending={actions.removing}
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
        onConfirm={() => {
          if (confirming)
            void actions.remove(confirming, () => setConfirming(null));
        }}
      />
    </>
  );
}

function RuleListSkeleton() {
  return (
    <div aria-busy="true" className="grid gap-2">
      {Array.from({ length: 3 }, (_, row) => (
        <Skeleton key={row} className="h-12 w-full" />
      ))}
    </div>
  );
}

/**
 * Cross-domain triage rules with domain and status filters: AI proposals to
 * approve, active rules to pause, disabled ones to bring back.
 */
export function TriageRulesSection({
  domain: controlledDomain,
  onDomainChange,
}: {
  domain?: StandingRuleDomain | null;
  onDomainChange?: (domain: StandingRuleDomain | null) => void;
} = {}) {
  const [localDomain, setLocalDomain] = useState<StandingRuleDomain | null>(
    controlledDomain ?? null,
  );
  const [status, setStatus] = useState<StandingRuleStatus | null>(null);
  const domain = onDomainChange ? (controlledDomain ?? null) : localDomain;
  const setDomain = onDomainChange ?? setLocalDomain;
  const rules = useQuery(
    standingRules.list.queryOptions({
      ...(domain ? { domain } : {}),
      ...(status ? { status } : {}),
    }),
  );
  return (
    <section aria-labelledby="triage-rules" className="grid gap-2 py-3">
      <h2 id="triage-rules" className="text-sm font-semibold">
        Triage rules{" "}
        {rules.data ? (
          <span className="font-normal text-muted-foreground tabular-nums">
            {formatCount(rules.data.items.length)}
          </span>
        ) : null}
      </h2>
      <p className="max-w-prose text-sm text-muted-foreground">
        Rules settle matching rows before Cubby asks. Approve AI proposals,
        pause a rule to ask again, or delete it.
      </p>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <FilterPills
          label="Filter rules by domain"
          value={domain}
          options={DOMAIN_OPTIONS}
          onChange={setDomain}
        />
        <FilterPills
          label="Filter rules by status"
          value={status}
          options={STATUS_OPTIONS}
          onChange={setStatus}
        />
      </div>
      {rules.isError ? (
        <QueryError query={rules} live="alert" title="triage rules" />
      ) : rules.isPending ? (
        <RuleListSkeleton />
      ) : rules.data.items.length === 0 ? (
        <EmptyState size="inline">
          {domain || status
            ? "No triage rules match these filters."
            : "No triage rules yet. Save one from a Needs you answer or an open cluster below."}
        </EmptyState>
      ) : (
        <TriageRuleRows rules={rules.data.items} label="Triage rules" />
      )}
    </section>
  );
}

const IGNORE = "ignore";
const OUTCOME_OPTIONS = [
  { value: IGNORE, label: "Ignore (not a purchase)" },
  ...financialTransactionKind.options.map((kind) => ({
    value: kind,
    label: sentenceCase(kind),
  })),
];

/** A member rule from one open cluster: its descriptor, direction and an outcome. */
function CreateRuleForm({
  cluster,
  onDone,
}: {
  cluster: StandingRuleCluster;
  onDone: () => void;
}) {
  const ids = useId();
  const create = useMutation(standingRules.create.mutationOptions());
  const [label, setLabel] = useState(cluster.sampleDescriptor);
  const [pattern, setPattern] = useState(cluster.normalizedDescriptor);
  const [outcome, setOutcome] = useState("");
  const kind = financialTransactionKind.safeParse(outcome);
  const ready =
    label.trim() !== "" &&
    pattern.trim() !== "" &&
    (outcome === IGNORE || kind.success);
  return (
    <form
      aria-label={`New rule for ${cluster.sampleDescriptor}`}
      className="flex flex-wrap items-end gap-2 rounded-control border border-hairline bg-well p-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready) return;
        create.mutate(
          {
            label: label.trim(),
            match: {
              domain: "finance",
              ...(cluster.accountShortcode
                ? { accountId: cluster.accountShortcode }
                : {}),
              field: "merchant",
              patternKind: "contains",
              pattern: pattern.trim(),
              direction: cluster.direction,
            },
            outcome:
              outcome === IGNORE
                ? {
                    domain: "finance",
                    disposition: "ignored",
                    dispositionReason: "not_a_purchase",
                  }
                : { domain: "finance", kind: kind.data },
          },
          {
            onSuccess: (rule) => {
              toast.success(`Saved rule ${rule.shortcode}: ${rule.label}.`);
              onDone();
            },
            onError: (error) => showErrorToast(error, "Couldn't create rule"),
          },
        );
      }}
    >
      <span className="grid gap-1 text-xs">
        <label htmlFor={`${ids}-label`}>Rule name</label>
        <Input
          id={`${ids}-label`}
          className="h-8 w-56 max-sm:w-full"
          maxLength={200}
          value={label}
          onChange={(event) => setLabel(event.target.value)}
        />
      </span>
      <span className="grid gap-1 text-xs">
        <label htmlFor={`${ids}-pattern`}>
          Merchant or statement description contains
        </label>
        <Input
          id={`${ids}-pattern`}
          className="h-8 w-48 max-sm:w-full"
          maxLength={200}
          value={pattern}
          onChange={(event) => setPattern(event.target.value)}
        />
      </span>
      <Picker
        mode="choose"
        compact
        label="Outcome"
        placeholder="Choose an outcome"
        value={outcome}
        onValueChange={(value) => setOutcome(value ?? "")}
        options={OUTCOME_OPTIONS}
      />
      <span className="text-xs text-muted-foreground">
        {sentenceCase(cluster.direction)} ·{" "}
        {cluster.accountShortcode ? "this account" : "every account"}
      </span>
      <Button type="submit" size="sm" disabled={!ready || create.isPending}>
        {create.isPending ? "Saving…" : "Create rule"}
      </Button>
      <Button type="button" size="sm" variant="ghost" onClick={onDone}>
        Cancel
      </Button>
    </form>
  );
}

/**
 * Open held statement rows grouped by account, descriptor and direction,
 * largest first: how many rows and dollars each group holds, a sample row, the
 * rule that would claim it, and a quick form to write one.
 */
export function OpenClustersPreview({ limit = 20 }: { limit?: number }) {
  const clusters = useQuery(
    standingRules.previewClusters.queryOptions({ limit }),
  );
  const [creating, setCreating] = useState<string | null>(null);
  if (clusters.isError)
    return <QueryError query={clusters} title="open clusters" />;
  if (clusters.isPending) return <RuleListSkeleton />;
  if (clusters.data.clusters.length === 0)
    return (
      <EmptyState size="inline">No open statement rows are held.</EmptyState>
    );
  return (
    <RecordList aria-label="Open clusters">
      {clusters.data.clusters.map((cluster) => (
        <RecordRow
          key={cluster.clusterKey}
          stacked
          clip={false}
          primary={
            <span className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="min-w-0 font-medium text-foreground-strong">
                {cluster.sampleDescriptor}
              </span>
              <Badge variant="outline" size="sm">
                {sentenceCase(cluster.direction)}
              </Badge>
              {cluster.matchingRuleShortcode ? (
                <>
                  <RuleCode code={cluster.matchingRuleShortcode} />
                  {cluster.matchingRuleStatus ? (
                    <Badge
                      variant={STATUS_TONES[cluster.matchingRuleStatus]}
                      size="sm"
                    >
                      {STATUS_LABELS[cluster.matchingRuleStatus]}
                    </Badge>
                  ) : null}
                </>
              ) : null}
            </span>
          }
          secondary={
            <div className="grid gap-1">
              <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 tabular-nums">
                <span>
                  {countLabel(cluster.openCount, "open row", {
                    formatted: true,
                  })}
                </span>
                <span aria-hidden="true">·</span>
                <span>{formatCurrency(cluster.totalAmountMinor / 100)}</span>
                {cluster.accountShortcode ? (
                  <EntityRefLink
                    entity="financialAccount"
                    id={cluster.accountShortcode}
                  />
                ) : null}
                <span>e.g.</span>
                <EntityRefLink
                  entity="sourceTransactionRecord"
                  id={cluster.sampleShortcode}
                />
              </p>
              {creating === cluster.clusterKey ? (
                <CreateRuleForm
                  cluster={cluster}
                  onDone={() => setCreating(null)}
                />
              ) : null}
            </div>
          }
          actions={
            cluster.matchingRuleShortcode ||
            creating === cluster.clusterKey ? null : (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setCreating(cluster.clusterKey)}
              >
                Create rule
              </Button>
            )
          }
        />
      ))}
    </RecordList>
  );
}
