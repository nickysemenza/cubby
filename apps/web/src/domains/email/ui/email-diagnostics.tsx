import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { MailTriagePreviewInput } from "@cubby/schemas/mailbox-research";
import {
  MAILBOX_CLASSIFICATION_LABEL,
  MAILBOX_CLASSIFICATION_STAGE_LABEL,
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
import { formatSmallCurrency } from "~/lib/number-format";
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
import { ErrorDisplay } from "~/ui/primitives/error-display";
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

const classificationLabel = (value: string | null | undefined) => {
  if (!value) return "Unknown";
  return (
    MAILBOX_CLASSIFICATION_LABEL[
      value as keyof typeof MAILBOX_CLASSIFICATION_LABEL
    ] ?? sentenceCase(value)
  );
};

const stageLabel = (value: string | null | undefined) => {
  if (!value) return "Unknown";
  return (
    MAILBOX_CLASSIFICATION_STAGE_LABEL[
      value as keyof typeof MAILBOX_CLASSIFICATION_STAGE_LABEL
    ] ?? sentenceCase(value)
  );
};

/** On-demand classifier and settlement previews for the Email's owner. */
export const EmailDiagnostics: DetailSlotComponent<"email"> = ({ record }) => {
  const effectiveRecordOwnedByViewer = fieldValueOf(
    record.fields.ownedByViewer,
  );
  const hydrated = useHydrated();
  const client = useQueryClient();
  const [model, setModel] = useState("live");
  const settlement = useMutation({
    mutationFn: (emailId: typeof record.id) =>
      imports.settlementNoticePreview.call({ emailId }),
    retry: false,
  });
  const notice =
    settlement.variables === record.id ? settlement.data : undefined;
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
            <ErrorDisplay error={preview.error} />
          )}
          {result && !preview.isPending && (
            <div aria-live="polite" className="space-y-1 text-sm">
              <p>
                {classificationLabel(result.classification)} ·{" "}
                {result.model ?? stageLabel(result.stage)}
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
                        value: `${result.triage.model ?? "No model call"}: ${classificationLabel(result.triage.classification)}`,
                      },
                      {
                        label: "Decision view",
                        icon: <AttributeIcon name="document" />,
                        value: result.view
                          ? `${result.view.bytes} bytes; ${result.view.incompleteReasons.map(sentenceCase).join(", ") || "complete"}`
                          : "Unavailable",
                      },
                      {
                        label: "Luna fallback",
                        icon: <AttributeIcon name="agent" />,
                        value: result.relevance
                          ? `${result.imageEvidence?.rawClassification ? classificationLabel(result.imageEvidence.rawClassification) : "No model call"} → ${classificationLabel(result.relevance.classification)}`
                          : "Not needed",
                      },
                      ...(result.imageEvidence
                        ? [
                            {
                              label: "Image evidence",
                              icon: <AttributeIcon name="photos" />,
                              value: `${result.imageEvidence.supplied}/${result.imageEvidence.candidates} images supplied; ${result.imageEvidence.sourceBytes} source bytes; ${result.imageEvidence.requestBytes} request bytes`,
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
                        value: `${result.usage.calls} / ${result.usage.elapsedMs} ms`,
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
      <section
        aria-label="Settlement evidence"
        className="grid justify-items-start gap-2"
      >
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!hydrated || settlement.isPending}
          onClick={() => settlement.mutate(record.id)}
        >
          Preview settlement notice
        </Button>
        {settlement.isError && settlement.variables === record.id && (
          <ErrorDisplay
            title="settlement preview"
            error={settlement.error}
            onRetry={() => settlement.mutate(record.id)}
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
    </Stack>
  );
};
