import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { MailTriagePreviewInput } from "@cubby/schemas/mailbox-research";
import {
  mailboxClassificationLabel,
  mailboxClassificationStageLabel,
} from "@cubby/schemas/mailbox-research";
import { supportedDecisionModelSchema } from "@cubby/schemas/values/ai/models";
import { sentenceCase } from "@cubby/schemas/values/text-case";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { imports } from "~/integrations/tanstack-query/generated/domains/imports.gen";
import { purchaseImport } from "~/integrations/tanstack-query/generated/domains/purchaseImport.gen";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { formatCount, formatSmallCurrency } from "~/lib/number-format";
import { formatOrderExportAmount } from "~/lib/order-export-amount";
import {
  AttributeIcon,
  registerAttributeIcons,
} from "~/ui/domain/attribute-icon";
import { Facts, FactsDensityProvider } from "~/ui/domain/facts";
import { Picker } from "~/ui/forms/picker";
import { AiIcon } from "~/ui/icons/ai.gen";
import { DebugIcon } from "~/ui/icons/debug.gen";
import { DocumentIcon } from "~/ui/icons/document.gen";
import { TimeIcon } from "~/ui/icons/time.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Stack } from "~/ui/surfaces/stack";

// Review fact glyphs outside the eager core and entity sets.
registerAttributeIcons({
  ai: AiIcon,
  debug: DebugIcon,
  document: DocumentIcon,
  time: TimeIcon,
});

const models = [
  { value: "live", label: "Live model split" },
  ...supportedDecisionModelSchema.options.map((value) => ({
    value,
    label: value,
  })),
];

function SettlementPreviewSection({
  emailId,
  hydrated,
}: {
  emailId: Parameters<
    typeof imports.settlementNoticePreview.call
  >[0]["emailId"];
  hydrated: boolean;
}) {
  const settlement = useMutation({
    mutationFn: (id: typeof emailId) =>
      imports.settlementNoticePreview.call({ emailId: id }),
    retry: false,
  });
  const notice = settlement.variables === emailId ? settlement.data : undefined;

  return (
    <section
      aria-label="Settlement evidence"
      className="grid justify-items-start gap-2"
    >
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={!hydrated || settlement.isPending}
        onClick={() => settlement.mutate(emailId)}
      >
        {settlement.isPending
          ? "Previewing settlement notice…"
          : "Preview settlement notice"}
      </Button>
      {settlement.isError && settlement.variables === emailId && (
        <InlineLoadFailure
          title="settlement preview"
          error={settlement.error}
          onRetry={() => settlement.mutate(emailId)}
        />
      )}
      {notice && (
        <output className="block text-sm">
          <p>
            {notice.status === "ready"
              ? "Printed evidence"
              : notice.status === "review"
                ? "Review required"
                : "Unsupported notice"}
            {notice.kind && ` · ${sentenceCase(notice.kind)}`}
            {notice.reference && ` · ${notice.reference}`}
          </p>
          {notice.reason && <p>{notice.reason}</p>}
          <ul>
            {notice.amounts.map((amount) => (
              <li key={amount.label + formatOrderExportAmount(amount)}>
                {amount.label} {formatOrderExportAmount(amount)}
              </li>
            ))}
          </ul>
          <p className="text-muted-foreground">
            Preview only. No payment or allocation changed.
          </p>
        </output>
      )}
    </section>
  );
}

/** On-demand classifier and settlement previews for the Email's owner. */
export const EmailDiagnostics: DetailSlotComponent<"email"> = ({ record }) => {
  const effectiveRecordOwnedByViewer = fieldValueOf(
    record.fields.ownedByViewer,
  );
  const hydrated = useHydrated();
  const client = useQueryClient();
  const [model, setModel] = useState("live");
  const preview = useMutation({
    mutationFn: (input: MailTriagePreviewInput) =>
      client.fetchQuery({
        ...purchaseImport.mailTriagePreview.queryOptions(input),
        staleTime: 0,
        gcTime: 0,
        retry: false,
      }),
    retry: false,
  });
  const isForRecord =
    preview.variables?.mailboxId === record.mailboxId &&
    preview.variables.messageId === record.messageId;
  const result = isForRecord ? preview.data : undefined;

  if (!effectiveRecordOwnedByViewer) return null;

  return (
    <Stack gap="md">
      {record.provider === "gmail" && (
        <section aria-label="Classification preview" className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Picker
              mode="choose"
              label="Preview decision model"
              options={models}
              value={model}
              onValueChange={(value) => setModel(value ?? "live")}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={!hydrated || preview.isPending}
              onClick={() =>
                preview.mutate({
                  mailboxId: record.mailboxId,
                  messageId: record.messageId,
                  decisionModel:
                    model === "live"
                      ? undefined
                      : supportedDecisionModelSchema.parse(model),
                })
              }
            >
              {preview.isPending
                ? "Previewing classification…"
                : "Preview classification"}
            </Button>
          </div>
          <Description size="xs">
            Refetches the Gmail original and runs the current classifier,
            including Luna when needed. Does not apply the result.
          </Description>
          {isForRecord && preview.error && (
            <InlineLoadFailure
              title="classification preview"
              error={preview.error}
              onRetry={() =>
                preview.mutate({
                  mailboxId: record.mailboxId,
                  messageId: record.messageId,
                  decisionModel:
                    model === "live"
                      ? undefined
                      : supportedDecisionModelSchema.parse(model),
                })
              }
            />
          )}
          {result && !preview.isPending && (
            <div aria-live="polite" className="space-y-1 text-sm">
              <p>
                {mailboxClassificationLabel(result.classification)} ·{" "}
                {result.model ?? mailboxClassificationStageLabel(result.stage)}
              </p>
              <Disclosure trace summary="Technical details" className="text-xs">
                <FactsDensityProvider density="compact">
                  <Facts
                    layout="list"
                    className="pb-2"
                    facts={[
                      {
                        label: "Classification reason",
                        icon: <AttributeIcon name="info" />,
                        value: result.reason,
                      },
                      {
                        label: "Decision model",
                        icon: <AttributeIcon name="ai" />,
                        value: `${result.triage.model ?? "No model call"}: ${mailboxClassificationLabel(result.triage.classification)}`,
                      },
                      {
                        label: "Decision view",
                        icon: <AttributeIcon name="document" />,
                        value: result.view
                          ? `${formatCount(result.view.bytes)} bytes; ${result.view.incompleteReasons.map(sentenceCase).join(", ") || "complete"}`
                          : "Unavailable",
                      },
                      {
                        label: "Luna fallback",
                        icon: <AttributeIcon name="agent" />,
                        value: result.relevance
                          ? `${result.imageEvidence?.rawClassification ? mailboxClassificationLabel(result.imageEvidence.rawClassification) : "No model call"} → ${mailboxClassificationLabel(result.relevance.classification)}`
                          : "Not needed",
                      },
                      ...(result.imageEvidence
                        ? [
                            {
                              label: "Image evidence",
                              icon: <AttributeIcon name="photos" />,
                              value: `${formatCount(result.imageEvidence.supplied)}/${formatCount(result.imageEvidence.candidates)} images supplied; ${formatCount(result.imageEvidence.sourceBytes)} source bytes; ${formatCount(result.imageEvidence.requestBytes)} request bytes`,
                            },
                            {
                              label: "Readability",
                              icon: <AttributeIcon name="quality" />,
                              value: `${result.imageEvidence.imageReadability ? sentenceCase(result.imageEvidence.imageReadability) : "Not reported"}; ${result.imageEvidence.complete ? "complete evidence" : "omitted evidence"}; detail retry ${result.imageEvidence.detailRetried ? "used" : "not used"}`,
                            },
                            {
                              label: "Image diagnostics",
                              icon: <AttributeIcon name="debug" />,
                              value:
                                result.imageEvidence.failures.join("; ") ||
                                "None",
                            },
                          ]
                        : []),
                      {
                        label: "Model calls / elapsed",
                        icon: <AttributeIcon name="time" />,
                        value: `${formatCount(result.usage.calls)} / ${formatCount(result.usage.elapsedMs)} ms`,
                      },
                      {
                        label: "Catalog / charged cost",
                        icon: <AttributeIcon name="money" />,
                        value: `${result.usage.standardCost === null ? "Unknown" : formatSmallCurrency(result.usage.standardCost)} / ${result.usage.chargedCost === null ? "Unknown" : formatSmallCurrency(result.usage.chargedCost)}${result.usage.accountingPending ? " (accounting pending)" : ""}`,
                      },
                      {
                        label: "Diagnostic Run",
                        icon: <AttributeIcon name="run" />,
                        value: <EntityRefLink entity="run" id={result.runId} />,
                      },
                    ]}
                  />
                </FactsDensityProvider>
              </Disclosure>
            </div>
          )}
        </section>
      )}
      <SettlementPreviewSection emailId={record.id} hydrated={hydrated} />
    </Stack>
  );
};
