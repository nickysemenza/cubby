import { type FunctionComponent, useState } from "react";

import { AttachExistingImageDialog } from "~/domains/image/ui/attach-existing-image-dialog";
import { ImageDetailMedia } from "~/domains/image/ui/image-detail";
import type { CollectionActionProps } from "~/entity/entity-detail/collection-actions";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { Button } from "~/ui/primitives/button";
import { Stack } from "~/ui/surfaces/stack";

import { ImageProcessingPanel } from "./image-processing-panel";
import {
  ImageSuggestionSnapshotSection,
  imageSuggestionSummary,
} from "./image-suggestion-snapshot";

/**
 * The image itself and its description and product identification state.
 * An image owns no gallery of its own — the record IS the picture.
 */
export const ImageMediaSection: DetailSlotComponent<"image"> = ({
  record: image,
}) => (
  <Stack gap="md">
    <ImageDetailMedia image={image} />
    <ImageProcessingPanel image={image} />
  </Stack>
);

export const ImageSuggestionsSection: DetailSlotComponent<"image"> = ({
  record: image,
}) => <ImageSuggestionSnapshotSection snapshot={image.suggestionSnapshot} />;

export const ImageSuggestionsSummary: DetailSlotComponent<"image"> = ({
  record: image,
}) => {
  const summary = image.suggestionSnapshot
    ? imageSuggestionSummary(image.suggestionSnapshot)
    : null;
  return summary ? (
    <span className="text-xs text-muted-foreground tabular-nums">
      {summary}
    </span>
  ) : null;
};

/** Attach action of the associations report. */
export const AttachImageAction: FunctionComponent<
  CollectionActionProps<"image">
> = ({ record: image }) => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        Attach to record
      </Button>
      {open && (
        <AttachExistingImageDialog
          image={image}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
};
