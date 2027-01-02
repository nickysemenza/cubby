import { galleryEntities } from "@cubby/schemas/entity-roster";
import {
  attachableImageEntity,
  attachmentRoleForEntity,
} from "@cubby/schemas/image";
import {
  productImagePurpose,
  type ProductImagePurpose,
} from "@cubby/schemas/image-summary";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import {
  useMutation,
  useInfiniteQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useId, useState } from "react";
import { toast } from "sonner";

import { entityLabel } from "~/entity/entities";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { buildSearchHitComboboxItem } from "~/entity/picker/combobox-builders";
import {
  pagination,
  pickerLexicalQueryOptions,
  pickerQueryState,
} from "~/entity/picker/entity-search-hooks";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { image as imageOperations } from "~/integrations/tanstack-query/generated/domains/image.gen";
import { lexicalSearch } from "~/integrations/tanstack-query/generated/domains/lexicalSearch.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { Label } from "~/ui/primitives/label";
import { Overlay } from "~/ui/surfaces/overlay";

const PURPOSE_OPTIONS: readonly PickerOption[] = [
  { value: "item", label: "Item photo" },
  { value: "packaging", label: "Packaging photo" },
  { value: "label", label: "Label or tag" },
];

export function AttachExistingImageDialog({
  image,
  onClose,
}: {
  image: ImageWithEntity;
  onClose: () => void;
}) {
  const targetInputId = useId();
  const purposeInputId = useId();
  const [query, setQuery] = useState("");
  const [target, setTarget] = useState<ComboboxItem | null>(null);
  const [purpose, setPurpose] = useState<ProductImagePurpose>("item");
  const queryClient = useQueryClient();
  const attachedIds = new Set(image.associations.map((item) => item.entityId));
  const targetSearch = useInfiniteQuery({
    ...pickerLexicalQueryOptions(
      {
        query: query.trim() || "_",
        entityKinds: image.contentType.startsWith("image/")
          ? [...attachableImageEntity.options]
          : [...galleryEntities],
        limit: pagination.pageSize,
      },
      lexicalSearch.find,
    ),
    enabled: query.trim().length > 0,
  });
  const targetItems = (targetSearch.data?.items ?? [])
    .filter((hit) => !attachedIds.has(hit.id))
    .map((hit) => {
      const item = buildSearchHitComboboxItem(hit, hit.entityKind);
      // A mixed-entity roster names each row's kind.
      return { ...item, detail: item.detail ?? entityLabel(hit.entityKind) };
    });
  const attach = useMutation(
    imageOperations.attachExisting.mutationOptions({
      onSuccess: async (result) => {
        void invalidateOperationTags(queryClient, ripple.image);
        toast.success(
          result.reused ? "Image was already attached." : "Image attached.",
        );
        onClose();
      },
    }),
  );
  const targetId = target?.id ?? "";
  const targetKind = attachableImageEntity.safeParse(
    parseShortcode(targetId)?.type,
  );
  const role = targetKind.success
    ? attachmentRoleForEntity(targetKind.data)
    : undefined;
  const isProduct = targetKind.success && targetKind.data === "product";

  return (
    <Overlay
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Attach to record"
      description="Search a record by name or shortcode. Choosing a Vendor or Cookbook replaces its logo or cover."
      onCancel={onClose}
      error={attach.error ? getErrorMessage(attach.error) : null}
      primary={{
        label:
          role === "logo"
            ? "Replace logo"
            : role === "cover"
              ? "Replace cover"
              : "Attach",
        pending: attach.isPending,
        disabled: !target || !role,
        onClick: async () => {
          await attach.mutateAsync({
            imageId: image.id,
            targetId,
            role,
            purpose: isProduct ? purpose : undefined,
          });
        },
      }}
    >
      <div className="space-y-3">
        <div className="space-y-2">
          <Label htmlFor={targetInputId}>Record</Label>
          <Picker
            inputId={targetInputId}
            label="Record"
            placeholder="Search by name, GDE-3FX7, PRJ-…"
            items={targetItems}
            value={target}
            setValue={setTarget}
            onSearchChange={setQuery}
            {...pickerQueryState(targetSearch)}
            clearable
          />
        </div>
        {isProduct && (
          <div className="space-y-2">
            <Label htmlFor={purposeInputId}>Product image use</Label>
            <Picker
              mode="choose"
              label="Product image use"
              inputId={purposeInputId}
              options={PURPOSE_OPTIONS}
              value={purpose}
              onValueChange={(value) =>
                setPurpose(productImagePurpose.catch("item").parse(value))
              }
            />
          </div>
        )}
      </div>
    </Overlay>
  );
}

type ImageWithEntity = DetailRecordOf<"image">;
