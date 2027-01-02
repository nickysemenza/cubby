import { Picker } from "~/ui/forms/picker";

const ARRANGEMENTS = [
  { value: "tree", label: "Tree" },
  { value: "flat", label: "Flat" },
] as const;

export function CategoryWorkspaceArrangement({
  nested,
  onChange,
}: {
  nested: boolean;
  onChange: (nested: boolean) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 py-2">
      <Picker
        mode="segmented"
        label="Category arrangement"
        options={ARRANGEMENTS}
        value={nested ? "tree" : "flat"}
        onValueChange={(value) => {
          if (value) onChange(value === "tree");
        }}
      />
      <span className="hidden text-sm text-muted-foreground md:inline">
        Select a row to inspect mappings and spending.
      </span>
      <a
        href="#category-spending-coverage"
        className="text-sm text-link underline underline-offset-4"
      >
        Spending coverage
      </a>
    </div>
  );
}
