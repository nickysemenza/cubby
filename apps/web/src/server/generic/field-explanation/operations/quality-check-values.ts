import {
  dataCheckPresentation,
  dataChecksByEntity,
  scoredEntities,
} from "@cubby/schemas/data-quality";
import { entitySchema, type Entity } from "@cubby/schemas/entity";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { fieldEnvelope, fieldEnvelopeFor } from "@cubby/schemas/field-envelope";
import type { QualityCheckValue } from "@cubby/schemas/field-explanation";
import { z } from "zod";

import {
  readRecordField,
  readDisplayReferenceField,
} from "~/entity/entity-references";

type Json = z.infer<ReturnType<typeof z.json>>;

const jsonField = z.json().optional();
const jsonEnvelope = fieldEnvelope(z.json(), z.json());
const fieldPlacement = z.object({ field: z.string() });

/**
 * The value each check's field holds on one detail read. Checks placed on a
 * section have no single value to show and are left out, as is a field the
 * projection does not carry: absence of a read is not an empty value.
 */
export function qualityCheckValues(
  entity: Entity,
  projection: Record<string, Json>,
  bound: (value: Json) => { value: Json; truncated: boolean },
): QualityCheckValue[] | undefined {
  const scored = z.enum(scoredEntities).safeParse(entity);
  if (!scored.success) return undefined;
  return dataChecksByEntity[scored.data].options.flatMap(
    (check): QualityCheckValue[] => {
      if (check.endsWith("_display_image")) {
        const images = readRecordField(projection, "displayImages", jsonField);
        return images === undefined
          ? []
          : [
              {
                check,
                field: "displayImages",
                label: "Display images",
                envelope: null,
                references: [],
                ...bound(images),
              },
            ];
      }
      const placement = fieldPlacement.safeParse(
        dataCheckPresentation[check].placement,
      );
      const field = placement.success
        ? entityFieldModels[entity].fields.find(
            (candidate) => candidate.key === placement.data.field,
          )
        : undefined;
      if (!field?.readKey) return [];
      const value = readRecordField(projection, field.readKey, jsonField);
      if (value === undefined) return [];
      const envelope = fieldEnvelopeFor(projection, field.readKey);
      return [
        {
          check,
          field: field.key,
          label: field.label,
          envelope: envelope ? jsonEnvelope.parse(envelope) : null,
          references: namedReferences(projection, field),
          ...bound(value),
        },
      ];
    },
  );
}

function namedReferences(
  projection: Record<string, Json>,
  field: Parameters<typeof readDisplayReferenceField>[1],
): QualityCheckValue["references"] {
  const linked = readDisplayReferenceField(projection, field);
  const entityKind = entitySchema.safeParse(linked?.entity);
  if (!linked || !entityKind.success) return [];
  return linked.items.map((item) => ({
    entityKind: entityKind.data,
    entityId: item.id,
    name: item.name,
  }));
}
