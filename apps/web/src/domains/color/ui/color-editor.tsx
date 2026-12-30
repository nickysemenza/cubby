import type {
  ColorFamilyShade,
  ColorRecord,
  ProductColorFact,
} from "@cubby/schemas/color";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useMutation } from "@tanstack/react-query";
import { useId, useState } from "react";

import { color as colorOperations } from "~/integrations/tanstack-query/generated/domains/color.gen";
import { Overlay } from "~/ui/surfaces/overlay";

import { BrandPill, type ColorBrand } from "./brand-pill";
import {
  isMixedName,
  MIXED_NAME,
  productUseText,
  shadeSourceText,
} from "./color-copy";
import { ColorSwatch } from "./color-swatch";
import {
  NO_SHADE,
  readShadeDraft,
  type ShadeDraft,
  shadeDraft,
} from "./shade-draft";
import { ShadeFields } from "./shade-fields";
import { useColorSaved } from "./use-color-undo";

/** A brand's own color, or the word every brand shares when it has no brand. */
export interface ColorTarget {
  name: string;
  brand: ColorBrand | null;
  /** Null when a brand uses the name but has no entry yet; saving makes one. */
  record: ColorRecord | null;
  shade: ProductColorFact;
  /** What a blank shade falls back to: the shared word, when there is one. */
  typical: ProductColorFact | null;
  productCount: number;
  ownCount: number;
}

export function ColorEditor({
  open,
  onOpenChange,
  target,
  palette,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: ColorTarget;
  palette: readonly ColorFamilyShade[];
}) {
  const formId = useId();
  const [edited, setEdited] = useState<ShadeDraft>();
  const draft = {
    ...(edited ?? shadeDraft(target.record, target.shade)),
    secondaryFamily: null,
  };
  const mixed = isMixedName(target.record, target.shade);
  const save = useMutation(colorOperations.setColor.mutationOptions());
  const saved = useColorSaved();
  const reading = readShadeDraft(draft, palette, target.typical ?? NO_SHADE);
  const submit = () => {
    if (!reading.value || save.isPending) return;
    const { family, hex } = reading.value;
    save.mutate(
      {
        family,
        hex,
        name: target.record?.name ?? target.name,
        brandId: target.brand?.id ?? null,
      },
      {
        onSuccess: (color) => {
          saved("Color saved", { color });
          onOpenChange(false);
        },
      },
    );
  };
  return (
    <Overlay
      open={open}
      onOpenChange={onOpenChange}
      title={target.brand ? "Edit color" : "Edit shared color"}
      error={save.isError ? getErrorMessage(save.error) : undefined}
      primary={{
        label: "Save color",
        form: formId,
        pending: save.isPending,
        disabled: !reading.value || (mixed && !edited),
      }}
    >
      <form
        id={formId}
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="flex min-w-0 items-center gap-3">
          <ColorSwatch
            color={edited ? reading.preview : target.shade}
            size="lg"
          />
          <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] justify-items-start gap-0.5">
            {target.brand ? <BrandPill brand={target.brand} link /> : null}
            <p className="text-base font-semibold break-words text-foreground-strong">
              {target.name}
            </p>
          </div>
        </div>
        <ShadeFields
          draft={draft}
          reading={reading}
          palette={palette}
          onChange={setEdited}
        />
        <p className="text-sm text-muted-foreground">
          {mixed
            ? MIXED_NAME
            : `${shadeSourceText(target.record, target.shade)}.`}{" "}
          {productUseText(target.productCount, target.ownCount)}.
          {target.brand ? null : " Brands with a shade of their own keep it."}
        </p>
      </form>
    </Overlay>
  );
}
