import type { AuditLogListOut } from "@cubby/schemas/audit";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { fieldAuthorityActionInput } from "@cubby/schemas/field-authority";
import { useMutation } from "@tanstack/react-query";
import type { z } from "zod";

import { fieldAuthority } from "~/integrations/tanstack-query/generated/domains/fieldAuthority.gen";
import { AttributeIcon } from "~/ui/domain/attribute-icon";
import { Button } from "~/ui/primitives/button";
import { ActionFailureNotice } from "~/ui/primitives/error-display";

function CubbyFieldActionRow({
  entity,
  entityId,
  suggestionId,
  fieldKey,
  label,
  icon,
}: {
  entity: z.infer<typeof fieldAuthorityActionInput>["entity"];
  entityId: string;
  suggestionId: string;
  fieldKey: string;
  label: string;
  icon: Parameters<typeof AttributeIcon>[0]["name"];
}) {
  const write = useMutation(fieldAuthority.apply.mutationOptions());
  return (
    <div className="grid gap-1">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="inline-flex items-center gap-1">
          <AttributeIcon name={icon} />
          {label}
        </span>
        {(["keep", "clear"] as const).map((action) => (
          <Button
            key={action}
            size="xs"
            variant="ghost"
            aria-label={action === "keep" ? `Keep ${label}` : `Undo ${label}`}
            disabled={write.isPending || write.isSuccess}
            onClick={() =>
              write.mutate({
                entity,
                id: entityId,
                field: fieldKey,
                action,
                suggestionId,
              })
            }
          >
            {action === "keep" ? "Keep" : "Undo"}
          </Button>
        ))}
        <output className="text-xs">
          {write.isSuccess
            ? write.variables.action === "clear"
              ? `${label}: Change undone.`
              : `${label}: Value kept.`
            : null}
        </output>
      </div>
      {write.error ? (
        <ActionFailureNotice
          title={`Couldn't apply ${label.toLowerCase()} change`}
          error={write.error}
        />
      ) : null}
    </div>
  );
}

/** Audited Cubby values are confirmed or vetoed through the assignment policy. */
export function CubbyFieldActions({
  entry,
}: {
  entry: AuditLogListOut["entries"][number];
}) {
  const entity = fieldAuthorityActionInput.shape.entity.safeParse(
    entry.entityKind,
  );
  if (
    !entity.success ||
    !entry.entityId ||
    entry.provenance?.scope.kind !== "fields"
  )
    return null;
  // The audit diff remains available for legacy entries without a write ordinal.
  if (
    entity.data === "product" &&
    !entry.provenance.inputs.some(
      (input) =>
        input &&
        typeof input === "object" &&
        !Array.isArray(input) &&
        input.kind === "field_write_revision" &&
        typeof input.revision === "string",
    )
  )
    return null;
  const fields = entityFieldModels[entity.data].fields.filter(
    (field) =>
      field.control?.suggest?.mode === "fill" &&
      entry.changes?.[field.key]?.to != null,
  );
  if (fields.length === 0) return null;
  return (
    <div className="grid gap-1 border-b border-border py-1">
      {fields.map((field) => (
        <CubbyFieldActionRow
          key={field.key}
          entity={entity.data}
          entityId={entry.entityId!}
          suggestionId={entry.entryKey}
          fieldKey={field.key}
          label={field.label}
          icon={field.icon}
        />
      ))}
    </div>
  );
}
