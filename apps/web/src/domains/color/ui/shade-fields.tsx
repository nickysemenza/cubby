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
  label,
  value,
  drawn,
  error,
  describedBy,
  onChange,
}: {
  id: string;
  label: string;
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
        aria-label={`Pick ${label.toLowerCase()}`}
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

/** Family, optional second color, and the exact shade of each. */
export function ShadeFields({
  draft,
  reading,
  palette,
  onChange,
}: {
  draft: ShadeDraft;
  reading: ReturnType<typeof readShadeDraft>;
  palette: readonly ColorFamilyShade[];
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
  const { errors, blank, blankSecond, preview } = reading;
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
            onValueChange={(value) =>
              onChange({ ...draft, family: familyValue(value) })
            }
          />
        )}
      </FormFieldGroup>
      <FormFieldGroup
        label="Shade"
        invalid={errors.shade !== undefined}
        error={
          errors.shade ? { type: "hex", message: errors.shade } : undefined
        }
        description="Leave blank to use the usual shade."
      >
        {({ controlId, describedBy }) => (
          <ShadeInput
            id={controlId}
            label="Shade"
            value={draft.shade}
            drawn={errors.shade ? blank : (preview.hexes[0] ?? null)}
            error={errors.shade !== undefined}
            describedBy={describedBy}
            onChange={(shade) => onChange({ ...draft, shade })}
          />
        )}
      </FormFieldGroup>
      <FormFieldGroup label="Second color">
        {({ controlId }) => (
          <Picker
            mode="choose"
            inputId={controlId}
            label="Second color"
            placeholder="None"
            clearable
            options={options}
            value={draft.secondaryFamily}
            onValueChange={(value) => {
              const secondaryFamily = familyValue(value);
              onChange({
                ...draft,
                secondaryFamily,
                secondShade: secondaryFamily ? draft.secondShade : "",
              });
            }}
          />
        )}
      </FormFieldGroup>
      {draft.secondaryFamily ? (
        <FormFieldGroup
          label="Second shade"
          invalid={errors.secondShade !== undefined}
          error={
            errors.secondShade
              ? { type: "hex", message: errors.secondShade }
              : undefined
          }
        >
          {({ controlId, describedBy }) => (
            <ShadeInput
              id={controlId}
              label="Second shade"
              value={draft.secondShade}
              drawn={
                errors.secondShade ? blankSecond : (preview.hexes[1] ?? null)
              }
              error={errors.secondShade !== undefined}
              describedBy={describedBy}
              onChange={(secondShade) => onChange({ ...draft, secondShade })}
            />
          )}
        </FormFieldGroup>
      ) : null}
    </div>
  );
}
