import { sumBy } from "es-toolkit";
import type { FC } from "react";
import {
  type Control,
  type FieldValues,
  useFormContext,
  useFormState,
  useWatch,
} from "react-hook-form";

import { EntityPrimitiveFields } from "~/entity/editing/entity-primitive-fields";
import { useStructuredSchema } from "~/entity/editing/structured-schema";
import { StructuredValueField } from "~/entity/editing/structured-value-field";
import { Badge } from "~/ui/primitives/badge";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import type { RecipeFormValues } from "./types";

/**
 * Yield draws from the field's generated structured schema (value, optional range end, unit), the
 * same editor every structured field uses; Servings shows once the yield names a unit other than
 * servings.
 */
export const YieldServingsFields: FC<{ mode: "create" | "edit" }> = ({
  mode,
}) => {
  const form = useFormContext<FieldValues>();
  const schema = useStructuredSchema("recipe", "yield");
  const yieldUnit = useWatch({ control: form.control, name: "yield.unit" });
  const showServings =
    typeof yieldUnit === "string" &&
    yieldUnit !== "" &&
    yieldUnit !== "servings";

  return (
    <Stack gap="sm">
      <StructuredValueField
        form={form}
        name="yield"
        label="Yield"
        schema={schema}
        creating={mode === "create"}
      />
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
