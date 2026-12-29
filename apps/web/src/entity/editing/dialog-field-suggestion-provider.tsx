import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useMemo } from "react";

import { fieldSuggestionBasisFromRecord } from "~/entity/suggestions/field-suggestion";
import { FieldSuggestionProvider } from "~/entity/suggestions/field-suggestion-provider";
import {
  suggestionContextKeys,
  suggestTargetsFor,
} from "~/entity/suggestions/suggestion-targets";

import type { EntityEditRecord } from "./types";

/**
 * Basis values a suggest target needs that this intent does not render — a
 * record-only evidence field (product `classificationEvidence`) has no form
 * path to watch, so its value comes off the record for the mount. `undefined`
 * when every basis key is a rendered field (the provider watches them all).
 */
export function staticSuggestionBasisFor(
  queryClient: QueryClient,
  entity: ShortcodeEntity,
  intentFields: readonly string[],
  record: EntityEditRecord | undefined,
): Readonly<Record<string, string | null>> | undefined {
  if (!record) return undefined;
  const targets = suggestTargetsFor(queryClient, entity, intentFields);
  const outside = suggestionContextKeys(entity, targets).filter(
    (key) => !intentFields.includes(key),
  );
  if (outside.length === 0) return undefined;
  return fieldSuggestionBasisFromRecord(
    queryClient,
    entity,
    targets,
    record,
    outside,
  );
}

/**
 * Lazy-loaded dialog boundary for `FieldSuggestionProvider`. Mounted only for
 * intents whose field roster declares at least one `control.suggest` target or
 * `resolution` field, keeping suggestion/review UI out of the static closure of
 * `entity-edit-dialog-content.tsx`.
 */
export function DialogFieldSuggestionProvider({
  entity,
  mode,
  fieldKeys,
  record,
  scopeKey,
  children,
}: {
  entity: ShortcodeEntity;
  mode: "create" | "edit";
  fieldKeys: readonly string[];
  record: EntityEditRecord | undefined;
  scopeKey: string;
  children: ReactNode;
}) {
  const queryClient = useQueryClient();
  const staticBasis = useMemo(
    () => staticSuggestionBasisFor(queryClient, entity, fieldKeys, record),
    [queryClient, entity, fieldKeys, record],
  );
  return (
    <FieldSuggestionProvider
      entity={entity}
      mode={mode}
      fieldKeys={fieldKeys}
      staticBasis={staticBasis}
      record={record}
      scopeKey={scopeKey}
    >
      {children}
    </FieldSuggestionProvider>
  );
}
