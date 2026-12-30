import type { ColorFamilyShade } from "@cubby/schemas/color";
import { productColorFamily } from "@cubby/schemas/product-color";
import { useMemo } from "react";

import { FormFieldGroup } from "~/ui/forms/form-field-group";
import { Picker } from "~/ui/forms/picker";
import { Input } from "~/ui/primitives/input";

import { ColorSwatch } from "./color-swatch";
import type { readShadeDraft, ShadeDraft } from "./shade-draft";

const familyValue = (value: string | null) =>
  productColorFamily.safeParse(value).data ?? null;

function ShadeInput({
  id,
  value,
  drawn,
  error,
  describedBy,
  onChange,
}: {
  id: string;
  value: string;
  /** The shade shown now: what is typed, or what blank falls back to. */
  drawn: string | null;
  error: boolean;
  describedBy: string | undefined;
  onChange: (value: string) => void;
}) {
  return (
    <div className="flex gap-2">
      <input
        type="color"
        aria-label="Pick shade"
        value={(drawn ?? "#808080").toLowerCase()}
        onChange={(event) => onChange(event.target.value.toUpperCase())}
        className="h-(--input-height) w-11 shrink-0 cursor-pointer rounded-control border border-input-border bg-sheet p-0.5 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-sm:h-11 max-sm:w-14"
      />
      <Input
        id={id}
        value={value}
        placeholder={drawn?.toUpperCase()}
        spellCheck={false}
        autoCapitalize="characters"
        autoComplete="off"
        maxLength={9}
        aria-invalid={error || undefined}
        aria-describedby={describedBy}
        onChange={(event) => onChange(event.target.value)}
        className="font-mono"
      />
    </div>
  );
}

/** Family and exact shade, with a second color where one is allowed. */
export function ShadeFields({
  draft,
  reading,
  palette,
  withSecond = false,
  onChange,
}: {
  draft: ShadeDraft;
  reading: ReturnType<typeof readShadeDraft>;
  palette: readonly ColorFamilyShade[];
  withSecond?: boolean;
  onChange: (draft: ShadeDraft) => void;
}) {
  const options = useMemo(
    () =>
      palette.map(({ family, hex }) => ({
        value: family,
        label: family,
        icon: (
          <ColorSwatch color={{ pattern: "solid", hexes: [hex] }} size="sm" />
        ),
      })),
    [palette],
  );
  const { error, preview } = reading;
  return (
    <div className="grid gap-x-3 gap-y-4 sm:grid-cols-2">
      <FormFieldGroup label="Family" required>
        {({ controlId }) => (
          <Picker
            mode="choose"
            inputId={controlId}
            label="Family"
            placeholder="Choose a family"
            options={options}
            value={draft.family}
            onValueChange={(value) => {
              const family = familyValue(value);
              onChange({
                ...draft,
                family,
                secondaryFamily:
                  draft.secondaryFamily === family
                    ? null
                    : draft.secondaryFamily,
              });
            }}
          />
        )}
      </FormFieldGroup>
      <FormFieldGroup
        label="Shade"
        invalid={error !== undefined}
        error={error ? { type: "hex", message: error } : undefined}
        description="Leave blank to use the usual shade."
      >
        {({ controlId, describedBy }) => (
          <ShadeInput
            id={controlId}
            value={draft.shade}
            drawn={preview.hexes[0] ?? null}
            error={error !== undefined}
            describedBy={describedBy}
            onChange={(shade) => onChange({ ...draft, shade })}
          />
        )}
      </FormFieldGroup>
      {withSecond ? (
        <FormFieldGroup label="Second color">
          {({ controlId }) => (
            <Picker
              mode="choose"
              inputId={controlId}
              label="Second color"
              placeholder="None"
              clearable
              options={options.filter(({ value }) => value !== draft.family)}
              value={draft.secondaryFamily}
              onValueChange={(value) =>
                onChange({ ...draft, secondaryFamily: familyValue(value) })
              }
            />
          )}
        </FormFieldGroup>
      ) : null}
    </div>
  );
}
