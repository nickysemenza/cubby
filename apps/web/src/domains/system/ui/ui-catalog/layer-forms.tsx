import { useId, useState } from "react";
import { type FieldValues, useForm } from "react-hook-form";

import { ArrayFieldManager } from "~/ui/forms/array-field-manager";
import { AliasesField, ChipsInput } from "~/ui/forms/chips-input";
import { DateRangeField } from "~/ui/forms/date-span-field";
import { DragPreviewFrame } from "~/ui/forms/drag-preview-frame";
import { FileDropField } from "~/ui/forms/file-drop-field";
import { ForeignAmountInput } from "~/ui/forms/foreign-amount-field";
import { FormFieldGroup } from "~/ui/forms/form-field-group";
import {
  FormWrapper,
  NullableNumericField,
  PlainDateField,
  SideBySideFields,
  TextareaField,
  UnifiedTextField,
} from "~/ui/forms/form-utils";
import { InlineEditActions } from "~/ui/forms/inline-edit-actions";
import { NumberInput } from "~/ui/forms/number-input";
import { Picker } from "~/ui/forms/picker";
import { PickerVisual } from "~/ui/forms/picker-visual";
import { QuantityInput } from "~/ui/forms/quantity-input";
import { RemoveButton } from "~/ui/forms/remove-button";
import { CountedSearch, SearchField } from "~/ui/forms/search-field";
import { ItemIcon } from "~/ui/icons/item.gen";
import { Input } from "~/ui/primitives/input";
import { Label } from "~/ui/primitives/label";

import { useFixture } from "./sandbox-context";
import { Demo, type SpecimenRenderers } from "./specimen-kit";

const SAMPLE_SEARCH_ITEMS = [
  "Olive oil, extra virgin",
  "Sea salt",
  "Red lentils",
  "Whole-grain oats",
  "Smoked paprika",
] as const;

function SearchFieldSpecimen() {
  const f = useFixture();
  const [value, setValue] = useState(f.productShort);
  const [counted, setCounted] = useState("oil");
  const needle = counted.trim().toLocaleLowerCase();
  const shown = needle
    ? SAMPLE_SEARCH_ITEMS.filter((item) =>
        item.toLocaleLowerCase().includes(needle),
      ).length
    : SAMPLE_SEARCH_ITEMS.length;
  return (
    <div className="grid max-w-sm gap-4">
      <Demo label="SearchField" stack>
        <SearchField label="Search pantry" value={value} onChange={setValue} />
      </Demo>
      <Demo label="CountedSearch" stack>
        <CountedSearch
          label="Filter staples"
          value={counted}
          onChange={setCounted}
          shown={shown}
          total={SAMPLE_SEARCH_ITEMS.length}
        />
      </Demo>
    </div>
  );
}

const SHELF_OPTIONS = [
  { value: "a", label: "Shelf A", hint: "12" },
  { value: "b", label: "Shelf B", hint: "4" },
  { value: "c", label: "Freezer drawer", detail: "Garage" },
  { value: "d", label: "Retired", disabledReason: "Archived location" },
];

function PickerSpecimen() {
  const f = useFixture();
  const [one, setOne] = useState<string | null>("b");
  const [chosen, setChosen] = useState<string | null>("a");
  const [many, setMany] = useState<string[]>(["a"]);
  const [seg, setSeg] = useState<string | null>("week");
  const [suggest, setSuggest] = useState(f.productShort);
  return (
    <div className="grid max-w-xl gap-4">
      <Demo label="Search (single)" stack>
        <Picker
          label="Shelf"
          options={SHELF_OPTIONS}
          value={one}
          onValueChange={setOne}
        />
      </Demo>
      <Demo label="Choose (single)" stack>
        <Picker
          mode="choose"
          label="Home shelf"
          options={SHELF_OPTIONS}
          value={chosen}
          onValueChange={setChosen}
        />
      </Demo>
      <Demo label="Choose (multiple, searchable)" stack>
        <Picker
          mode="choose"
          multiple
          label="Shelves"
          options={SHELF_OPTIONS}
          values={many}
          onValuesChange={setMany}
        />
      </Demo>
      <Demo label="Segmented">
        <Picker
          mode="segmented"
          label="Range"
          options={[
            { value: "day", label: "Day" },
            { value: "week", label: "Week" },
            { value: "month", label: "Month" },
          ]}
          value={seg}
          onValueChange={setSeg}
        />
      </Demo>
      <Demo label="Suggest" stack>
        <Picker
          mode="suggest"
          label="Name"
          options={[
            { value: "Olive oil", label: "Olive oil" },
            { value: "Oat milk", label: "Oat milk" },
          ]}
          value={suggest}
          onValueChange={setSuggest}
        />
      </Demo>
    </div>
  );
}

function PickerVisualSpecimen() {
  return (
    <Demo label="Icon, colour and sizes">
      <PickerVisual item={{ icon: <ItemIcon /> }} />
      <PickerVisual item={{ color: "var(--category-1)" }} />
      <PickerVisual item={{ color: "var(--category-5)" }} size={24} />
      <PickerVisual item={{}} size={16} />
    </Demo>
  );
}

function NumberInputSpecimen() {
  const [value, setValue] = useState<number | null>(3);
  const [price, setPrice] = useState<number | null>(18.49);
  return (
    <Demo label="Default, stepper and small">
      <NumberInput
        aria-label="Quantity"
        value={value}
        onValueChange={setValue}
        className="w-28"
      />
      <NumberInput
        aria-label="Servings"
        value={value}
        onValueChange={setValue}
        min={0}
        max={12}
        stepButtons
      />
      <NumberInput
        aria-label="Price"
        size="sm"
        value={price}
        onValueChange={setPrice}
        format={{ style: "currency", currency: "USD" }}
        className="w-28"
      />
    </Demo>
  );
}

function QuantityInputSpecimen() {
  const [value, setValue] = useState<number | null>(1.5);
  return (
    <div className="flex items-center gap-3">
      <QuantityInput
        aria-label="Amount"
        value={value}
        onChange={setValue}
        className="w-28"
      />
      <span className="font-mono text-xs text-muted-foreground">
        value = {String(value)}
      </span>
    </div>
  );
}

function ForeignAmountSpecimen() {
  const id = useId();
  const [minor, setMinor] = useState<number | null>(129_900);
  const [euros, setEuros] = useState<number | null>(1849);
  return (
    <Demo label="JPY and EUR">
      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-jpy`}>Paid in yen</Label>
        <ForeignAmountInput
          id={`${id}-jpy`}
          currency="JPY"
          minorValue={minor}
          onMinorChange={setMinor}
        />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-eur`}>Paid in euros</Label>
        <ForeignAmountInput
          id={`${id}-eur`}
          currency="EUR"
          minorValue={euros}
          onMinorChange={setEuros}
        />
      </div>
    </Demo>
  );
}

function ChipsInputSpecimen() {
  const f = useFixture();
  const id = useId();
  const [tags, setTags] = useState<string[]>([...f.tags]);
  return (
    <div className="grid max-w-md gap-1.5">
      <Label htmlFor={`${id}-tags`}>Tags</Label>
      <ChipsInput
        id={`${id}-tags`}
        value={tags}
        onChange={setTags}
        placeholder="Add tag…"
      />
      <AliasesFieldSample />
    </div>
  );
}

function AliasesFieldSample() {
  const form = useForm<FieldValues>({
    defaultValues: { aliases: ["EVOO", "Olive oil (extra virgin)"] },
  });
  return <AliasesField form={form} />;
}

function FormFieldGroupSpecimen() {
  return (
    <div className="grid max-w-sm gap-4">
      <FormFieldGroup
        label="Name"
        description="How the product appears in lists."
      >
        {({ controlId, describedBy }) => (
          <Input
            id={controlId}
            aria-describedby={describedBy}
            defaultValue="Olive oil"
          />
        )}
      </FormFieldGroup>
      <FormFieldGroup
        label="Quantity"
        description="Bottles on the shelf now."
        invalid
        error={{ type: "min", message: "Quantity can't be negative." }}
      >
        {({ controlId, describedBy }) => (
          <Input
            id={controlId}
            aria-invalid
            aria-describedby={describedBy}
            defaultValue="-2"
          />
        )}
      </FormFieldGroup>
    </div>
  );
}

type SampleForm = {
  name: string | null;
  notes: string | null;
  bought: string | null;
  price: number | null;
  qty: number | null;
};

function FormUtilsSpecimen() {
  const f = useFixture();
  const form = useForm<SampleForm>({
    defaultValues: {
      name: f.productShort,
      notes: f.sentence,
      bought: "2026-10-12",
      price: f.amount,
      qty: 1.5,
    },
  });
  return (
    <div className="max-w-xl">
      <FormWrapper
        form={form}
        onSubmit={() => {}}
        isPending={false}
        submitButtonText="Save product"
        onCancel={() => form.reset()}
      >
        <UnifiedTextField
          form={form}
          name="name"
          label="Name"
          placeholder="Product name"
        />
        <SideBySideFields narrowFirst>
          <NullableNumericField
            form={form}
            name="qty"
            label="Qty"
            placeholder="1"
            fraction
          />
          <NullableNumericField
            form={form}
            name="price"
            label="Price"
            placeholder="0.00"
            step="0.01"
            prefix="$"
          />
        </SideBySideFields>
        <PlainDateField form={form} name="bought" label="Bought" />
        <TextareaField form={form} name="notes" label="Notes" nullable />
      </FormWrapper>
    </div>
  );
}

function DateSpanFieldSpecimen() {
  const form = useForm<FieldValues>({
    defaultValues: { due: { start: "2026-12-01", end: "2026-12-14" } },
  });
  return (
    <div className="max-w-sm">
      <DateRangeField
        form={form}
        name="due"
        label="Due"
        clearable
        semantics="deadline"
      />
    </div>
  );
}

function ArrayFieldManagerSpecimen() {
  const form = useForm<FieldValues>({
    defaultValues: {
      steps: [{ text: "Warm the pan" }, { text: "Add the oil" }],
    },
  });
  return (
    <div className="max-w-md">
      <ArrayFieldManager<{ text: string }>
        form={form}
        name="steps"
        title="Steps"
        addButtonText="Add step"
        itemLabel="Step"
        itemClassName="items-center"
        emptyValue={{ text: "" }}
      >
        {(item, index) => (
          <Input
            className="min-w-0 flex-1"
            aria-label={`Step ${index + 1}`}
            {...form.register(`steps.${index}.text`)}
            defaultValue={item.text}
          />
        )}
      </ArrayFieldManager>
    </div>
  );
}

function FileDropFieldSpecimen() {
  const [names, setNames] = useState<string[]>([]);
  return (
    <div className="grid max-w-md gap-3">
      <FileDropField
        accept="image/*,application/pdf"
        label="Drop receipts"
        description="Photos or PDFs, up to 10 MB each."
        multiple
        onFilesAdded={(files) => setNames(files.map((file) => file.name))}
      />
      <FileDropField
        accept="image/*"
        label="Add photo"
        mode="compact"
        onFilesAdded={() => {}}
      />
      {names.length ? (
        <p className="text-xs text-muted-foreground">{names.join(", ")}</p>
      ) : null}
    </div>
  );
}

function InlineEditActionsSpecimen() {
  return (
    <Demo label="Enabled and disabled">
      <InlineEditActions onSave={() => {}} onCancel={() => {}} />
      <InlineEditActions onSave={() => {}} onCancel={() => {}} disabled />
    </Demo>
  );
}

function RemoveButtonSpecimen() {
  return (
    <Demo label="Remove and delete">
      <RemoveButton aria-label="Remove tag" />
      <RemoveButton aria-label="Delete photo" meaning="delete" />
      <RemoveButton aria-label="Remove row" size="icon-xs" />
    </Demo>
  );
}

function DragPreviewFrameSpecimen() {
  const f = useFixture();
  return (
    <Demo label="Valid and invalid drop">
      <DragPreviewFrame className="px-3 py-2 text-sm">
        {f.productShort}
      </DragPreviewFrame>
      <DragPreviewFrame valid={false} className="px-3 py-2 text-sm">
        Can&apos;t drop here
      </DragPreviewFrame>
    </Demo>
  );
}

export const formSpecimens: SpecimenRenderers<"forms"> = {
  "search-field": SearchFieldSpecimen,
  picker: PickerSpecimen,
  "picker-visual": PickerVisualSpecimen,
  "number-input": NumberInputSpecimen,
  "quantity-input": QuantityInputSpecimen,
  "foreign-amount-field": ForeignAmountSpecimen,
  "chips-input": ChipsInputSpecimen,
  "form-field-group": FormFieldGroupSpecimen,
  "form-utils": FormUtilsSpecimen,
  "date-span-field": DateSpanFieldSpecimen,
  "array-field-manager": ArrayFieldManagerSpecimen,
  "file-drop-field": FileDropFieldSpecimen,
  "inline-edit-actions": InlineEditActionsSpecimen,
  "remove-button": RemoveButtonSpecimen,
  "drag-preview-frame": DragPreviewFrameSpecimen,
};
