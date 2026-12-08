import { sumBy } from "es-toolkit";
import { type FC, useId } from "react";
import {
  type Control,
  Controller,
  type useForm,
  useFormState,
  useWatch,
} from "react-hook-form";

import { EntityPrimitiveFields } from "~/entity/editing/entity-primitive-fields";
import { FormFieldGroup } from "~/ui/forms/form-field-group";
import { NullableNumericField, SideBySideFields } from "~/ui/forms/form-utils";
import { Badge } from "~/ui/primitives/badge";
import { Input } from "~/ui/primitives/input";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import type { RecipeFormValues } from "./types";

// Yield and Servings fields with smart hide behavior
export const YieldServingsFields: FC<{
  form: ReturnType<typeof useForm<RecipeFormValues>>;
  mode: "create" | "edit";
}> = ({ form, mode }) => {
  const yieldUnitId = useId();
  const yieldUnit = useWatch({ control: form.control, name: "yield.unit" });

  // Show servings field if yield unit is set and not "servings"
  const showServings = yieldUnit && yieldUnit !== "servings";

  return (
    <Stack gap="sm">
      <SideBySideFields>
        <NullableNumericField
          form={form}
          name="yield.value"
          label="Yield Value (Optional)"
          placeholder="e.g., 24"
        />
        <Controller
          control={form.control}
          name="yield.unit"
          render={({ field }) => (
            <FormFieldGroup htmlFor={yieldUnitId} label="Yield Unit">
              <Input
                id={yieldUnitId}
                placeholder="e.g., cookies, servings, cups"
                value={field.value ?? ""}
                onChange={(e) => field.onChange(e.target.value || null)}
              />
            </FormFieldGroup>
          )}
        />
      </SideBySideFields>

      {showServings && (
        <EntityPrimitiveFields
          entity="recipe"
          mode={mode}
          section="servings"
          options={{ servings: { placeholder: "How many portions?" } }}
        />
      )}
    </Stack>
  );
};

// Live tally for the sticky footer: counts + a dirty stamp. Subscribed
// narrowly via control so keystrokes re-render this strip, not the form.
export const EditorTally: FC<{ control: Control<RecipeFormValues> }> = ({
  control,
}) => {
  const sections = useWatch({ control, name: "sections" });
  // dirtyFields, not isDirty: registering the URL/yield inputs materializes
  // their objects ({url: undefined} vs null), which trips isDirty on load.
  const { dirtyFields } = useFormState({ control });
  const isDirty = Object.keys(dirtyFields).length > 0;
  const ingredients = sumBy(sections ?? [], (s) => s?.ingredients?.length ?? 0);
  const steps = sumBy(sections ?? [], (s) => s?.instructions?.length ?? 0);

  return (
    <Row
      align="center"
      gap="sm"
      className="min-w-0 text-xs font-medium text-muted-foreground"
    >
      <span className="truncate tabular-nums">
        {ingredients} ingredients · {steps} steps
      </span>
      {isDirty && <Badge variant="destructive">Unsaved</Badge>}
    </Row>
  );
};
