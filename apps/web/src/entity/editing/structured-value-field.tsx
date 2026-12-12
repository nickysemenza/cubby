import type { ComponentProps } from "react";

import {
  StructuredArrayRowReferenceTitle,
  StructuredReferencePicker,
} from "./structured-reference-field";
import {
  type StructuredReferenceRenderers,
  StructuredValueFieldCore,
} from "./structured-value-field-core";

const syncReferenceRenderers: StructuredReferenceRenderers = {
  ReferencePicker: StructuredReferencePicker,
  ArrayRowReferenceTitle: StructuredArrayRowReferenceTitle,
  wrapInSuspense: false,
};

export function StructuredValueField(
  props: Omit<
    ComponentProps<typeof StructuredValueFieldCore>,
    "referenceRenderers"
  >,
) {
  return (
    <StructuredValueFieldCore
      {...props}
      referenceRenderers={syncReferenceRenderers}
    />
  );
}
