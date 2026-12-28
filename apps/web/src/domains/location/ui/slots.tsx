import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { FunctionComponent } from "react";

import { AiDescriptionSection } from "~/domains/location/ui/ai-description-section";
import type { CollectionActionProps } from "~/entity/entity-detail/collection-actions";

/** Analyze action of the AI description report: the photo analysis and its proposal review. */
export const AnalyzeLocationAction: FunctionComponent<
  CollectionActionProps<"location">
> = ({ record: location }) => {
  const effectiveLocationImages = fieldValueOf(location.fields.images);
  return (
    <AiDescriptionSection
      locationId={location.id}
      hasImages={(effectiveLocationImages ?? []).length > 0}
    />
  );
};
