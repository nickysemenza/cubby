import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { preferredImageUrl } from "@cubby/schemas/image-summary";
import { ImageIcon } from "@phosphor-icons/react/dist/csr/Image";
import { useState } from "react";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { Picker } from "~/ui/combobox/picker";
import { Panel } from "~/ui/layout/panel";
import { Image } from "~/ui/media/image";
import { Description } from "~/ui/text/description";

interface ImageDetailProps {
  image: ImageWithEntity;
}

/** The record's media, shared by the phone hero and desktop detail rail. */
export function ImageDetailMedia({ image }: ImageDetailProps) {
  const [preview, setPreview] = useState<"original" | "transparent" | null>(
    null,
  );
  const transparent = fieldValueOf(image.fields.representations)?.transparent;
  const showTransparent =
    transparent &&
    (preview === "transparent" ||
      (preview === null &&
        fieldValueOf(image.fields.representations)?.preferredKind ===
          "transparent"));
  return (
    <div className="space-y-2">
      {image.status === "UPLOADED" ? (
        <Picker
          mode="segmented"
          label="Image preview representation"
          options={[
            { value: "original", label: "Original" },
            {
              value: "transparent",
              label: "Transparent",
              ...(!transparent && {
                disabledReason: "No transparent version yet",
              }),
            },
          ]}
          value={showTransparent ? "transparent" : "original"}
          onValueChange={(value) => {
            if (value === "original" || value === "transparent")
              setPreview(value);
          }}
        />
      ) : null}
      <Panel
        tone="default"
        flush
        className="relative aspect-square w-full max-md:rounded-none max-md:border-x-0 md:max-w-sm"
      >
        {image.status === "UPLOADED" ? (
          <Image
            src={
              preview === "original"
                ? (fieldValueOf(image.fields.url) ?? undefined)
                : showTransparent
                  ? (transparent ?? fieldValueOf(image.fields.url) ?? undefined)
                  : preferredImageUrl({
                      url: fieldValueOf(image.fields.url) ?? "",
                      representations:
                        fieldValueOf(image.fields.representations) ?? undefined,
                    })
            }
            alt={image.filename}
            displayWidth={640}
            className="absolute inset-0 h-full w-full object-contain"
            style={
              showTransparent
                ? {
                    backgroundColor: "var(--color-card)",
                    backgroundImage:
                      "conic-gradient(var(--color-muted) 25%, transparent 0 50%, var(--color-muted) 0 75%, transparent 0)",
                    backgroundSize: "16px 16px",
                  }
                : undefined
            }
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center bg-muted/30">
            <div className="text-center">
              <ImageIcon className="mx-auto size-12 text-muted-foreground/50" />
              <Description className="mt-2">
                {image.status === "PENDING"
                  ? "Upload pending..."
                  : "Upload failed"}
              </Description>
            </div>
          </div>
        )}
      </Panel>
    </div>
  );
}

type ImageWithEntity = DetailRecordOf<"image">;
