import { entityAttachmentRead } from "@cubby/schemas/entity-read-media";
import { imageOut, partitionEntityFiles } from "@cubby/schemas/image";
import { publicOriginalImageUrl } from "@cubby/schemas/image-summary";
import { useQueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { readRecordField } from "~/entity/entity-references";
import { StateBadge } from "~/ui/domain/state-badge";

import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";
import { recordStateOf } from "./record-header";

/** The images and documents a detail record carries, each with a public URL. */
export function detailFiles<E extends GenericDetailEntity>(
  entity: E,
  record: DetailRecordOf<E>,
) {
  const attachments = partitionEntityFiles(
    readRecordField(
      record,
      "attachments",
      z.array(entityAttachmentRead).optional(),
    ) ?? [],
  );
  // Product's domain gallery excludes confirmed labels; the universal
  // attachment list remains complete for documents and write preconditions.
  // An empty outcome has no local gallery; the canonical cover can still apply.
  const images =
    entity === "product"
      ? partitionEntityFiles(
          readRecordField(record, "images", z.array(imageOut).nullish()) ?? [],
        ).images
      : attachments.images;
  const toDisplayFile = (image: z.output<typeof imageOut>) => {
    const url = publicOriginalImageUrl(image);
    return url ? [{ ...image, url }] : [];
  };
  return {
    images: images.flatMap(toDisplayFile),
    documents: attachments.documents.flatMap(toDisplayFile),
  };
}

/** State options are alternatives. Their declaration order is not a history. */
export function RecordStatus<E extends GenericDetailEntity>({
  entity,
  record,
}: {
  entity: E;
  record: DetailRecordOf<E>;
}) {
  const state = recordStateOf(useQueryClient(), entity, record);
  return state ? (
    <span data-record-status className="contents">
      <StateBadge
        option={state.option}
        phase={state.phase}
        reason={state.reason}
        wait={state.wait}
        stalled={state.stalled}
      />
    </span>
  ) : null;
}
