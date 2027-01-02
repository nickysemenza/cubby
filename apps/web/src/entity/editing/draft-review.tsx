import { parseShortcode } from "@cubby/schemas/values/shortcode";
import type { QueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityDetailFor } from "~/entity/entity-detail";
import { entityMetadata } from "~/entity/metadata";
import { negotiatedDetail } from "~/entity/presentation/negotiated-detail";
import { Button } from "~/ui/primitives/button";
import { ActionFailureNotice } from "~/ui/primitives/error-display";
import { Table } from "~/ui/primitives/table";

import { dialogSessionRequest } from "./editor-requests";
import type { EntityEditDialogProps } from "./entity-edit-dialog";
import type { EntityFieldExtensions } from "./entity-field-extensions";
import { unsupportedSpecializedFields } from "./entity-primitive-fields-core";
import {
  initialEntityEditValues,
  isResolvedEntityEdit,
  resolveEntityEdit,
} from "./kernel";
import type { EditableEntity, EntityEditRecord } from "./types";
import type { EntityEditValue, EntityEditValueBag } from "./value-schema";

export interface DraftReview {
  record: EntityEditRecord;
  current: EntityEditValueBag;
  draft: EntityEditValueBag;
}

export async function readDraftReview<E extends EditableEntity>({
  queryClient,
  request,
  record,
  baselineSurface,
  draft,
  extensions,
  fieldLabel,
}: Pick<EntityEditDialogProps<E>, "request" | "baselineSurface"> & {
  queryClient: QueryClient;
  record: EntityEditRecord;
  draft: EntityEditValueBag;
  extensions: EntityFieldExtensions;
  fieldLabel: (key: string) => string;
}): Promise<DraftReview> {
  const surface = baselineSurface ?? negotiatedDetail(record)?.surface;
  const current = await entityDetailFor(request.entity, surface).readFresh(
    record.id,
  );
  if (current?.id !== record.id)
    throw new Error("This record is no longer available. Your draft is kept.");
  const presentation = negotiatedDetail(current);
  if (!presentation?.revision || !presentation.editor)
    throw new Error(
      "The server couldn’t provide a version to review. Your draft is kept.",
    );
  const sessionRequest = dialogSessionRequest<E>(
    { ...request, seed: undefined },
    current,
  );
  const resolved = resolveEntityEdit(queryClient, sessionRequest);
  if (!isResolvedEntityEdit(resolved))
    throw new Error(resolved.issues.map(({ message }) => message).join(" "));
  const fields = resolved.fields.map(({ id }) => id);
  const unsupported = unsupportedSpecializedFields(
    request.entity,
    entityMetadata(queryClient, request.entity).fields.fields.filter(
      ({ key }) => fields.includes(key),
    ),
    extensions,
  );
  const unavailable = new Set([
    ...unsupported,
    ...Object.keys(draft).filter((id) => !fields.includes(id)),
  ]);
  if (unavailable.size > 0)
    throw new Error(
      `This editor can’t review these fields: ${[...unavailable].map(fieldLabel).join(", ")}. Your draft is kept.`,
    );
  return {
    record: current,
    current: initialEntityEditValues(resolved, sessionRequest),
    draft,
  };
}

function reviewValue(value: EntityEditValue) {
  if (value === undefined || value === null || value === "") return "Empty";
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "boolean") return value ? "Yes" : "No";
  const record = typeof value === "string" ? parseShortcode(value) : null;
  if (record)
    return <EntityRefLink entity={record.type} id={record.shortcode} />;
  return typeof value === "object"
    ? JSON.stringify(value, null, 2)
    : String(value);
}

export function DraftReviewPanel({
  review,
  loading,
  error,
  canRead,
  fieldLabel,
  onLoad,
  onApply,
  onCancel,
}: {
  review: DraftReview | null;
  loading: boolean;
  error: string | null;
  canRead: boolean;
  fieldLabel: (key: string) => string;
  onLoad: () => void;
  onApply: (review: DraftReview) => void;
  onCancel: () => void;
}) {
  const comparisonHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (review) comparisonHeading.current?.focus();
  }, [review]);

  return (
    <section
      aria-label="Review draft"
      className="space-y-2 rounded-well bg-well p-3 text-sm"
    >
      {review ? (
        <>
          <h3
            ref={comparisonHeading}
            tabIndex={-1}
            className="font-medium text-foreground"
          >
            Review your draft against the current record
          </h3>
          <div className="overflow-x-auto">
            <Table layout="fixed" className="min-w-[26rem] text-left">
              <thead>
                <tr>
                  <th scope="col" className="w-1/4 pb-1">
                    Field
                  </th>
                  <th scope="col" className="pb-1">
                    Current value
                  </th>
                  <th scope="col" className="pb-1">
                    Your draft
                  </th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(review.draft).map(([field, value]) => (
                  <tr
                    key={field}
                    className="border-t border-hairline-soft align-top"
                  >
                    <th scope="row" className="py-1.5 pr-2 break-words">
                      {fieldLabel(field)}
                    </th>
                    <td className="py-1.5 pr-2 break-words whitespace-pre-wrap">
                      {reviewValue(review.current[field])}
                    </td>
                    <td className="py-1.5 break-words whitespace-pre-wrap">
                      {reviewValue(value)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" onClick={() => onApply(review)}>
              Apply reviewed draft
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onCancel}
            >
              Keep draft
            </Button>
          </div>
        </>
      ) : (
        <>
          <p className="font-medium text-foreground">
            {canRead
              ? "Your draft is kept. Review it before saving."
              : "This editor can’t review your saved draft."}
          </p>
          {error ? (
            <ActionFailureNotice
              title="Couldn’t load current values"
              messages={[error]}
            />
          ) : null}
          {canRead ? (
            <Button
              data-draft-review-action=""
              type="button"
              variant="outline"
              size="sm"
              disabled={loading}
              onClick={onLoad}
            >
              {loading ? "Loading current values…" : "Load current values"}
            </Button>
          ) : null}
        </>
      )}
    </section>
  );
}

export function DraftMediaReviewPanel({
  saved,
  disabled,
  onDiscard,
}: {
  saved: boolean;
  disabled: boolean;
  onDiscard: () => void;
}) {
  return (
    <section
      aria-label="Review media changes"
      className="space-y-2 rounded-well bg-well p-3 text-sm"
    >
      <p>
        {saved
          ? "Cubby can’t show the photos or documents from your saved draft. Discard those media changes and add them again if needed."
          : "The record changed. Discard your photo changes to review the rest of your draft."}
      </p>
      <Button
        data-draft-review-action=""
        type="button"
        variant="outline"
        size="sm"
        disabled={disabled}
        onClick={onDiscard}
      >
        {saved ? "Discard saved media changes" : "Discard photo changes"}
      </Button>
    </section>
  );
}
