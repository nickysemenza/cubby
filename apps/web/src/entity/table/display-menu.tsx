import { createContext, useState, type ReactNode } from "react";

import type { Icon } from "~/ui/icon";
import { CheckIcon } from "~/ui/icons/check.gen";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { OptionsIcon } from "~/ui/icons/options.gen";
import { Button } from "~/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/ui/primitives/popover";
import { Overlay } from "~/ui/surfaces/overlay";

/** A labelled row of the Display popover: the control keeps its own menu. */
export function DisplayRow({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-(--control-height) items-center justify-between gap-3">
      <span className="text-xs text-muted-foreground">{label}</span>
      <div className="flex min-w-0 justify-end">{children}</div>
    </div>
  );
}

/**
 * How the records are shown: layout, sort, group and columns behind one control.
 * Every choice keeps its existing owner (the URL's view and groupBy, the table's
 * sorting and layout). Header menus still sort and group directly. A dot marks a
 * non-default arrangement, so nothing is hidden in here silently.
 */
/**
 * Layout controls for a routed list that does not run through GenericEntityList,
 * whose sections otherwise reach the toolbar's Display through ListQueryState.
 */
export const ListDisplaySectionsContext = createContext<ReactNode>(null);

export function DisplayMenu({
  children,
  columns,
  hiddenColumnCount = 0,
  customized = false,
}: {
  children?: ReactNode;
  /** The table's column customizer; lists without a table omit it. */
  columns?: ReactNode;
  hiddenColumnCount?: number;
  customized?: boolean;
}) {
  const [columnsOpen, setColumnsOpen] = useState(false);
  return (
    <>
      <Popover>
        <PopoverTrigger
          render={
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="relative h-(--input-height) shrink-0 gap-1.5 text-sm"
            />
          }
        >
          <OptionsIcon className="size-3.5" />
          Display
          {customized && (
            <>
              <span
                aria-hidden
                data-display-customized=""
                className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-primary"
              />
              <span className="sr-only"> (customized)</span>
            </>
          )}
        </PopoverTrigger>
        <PopoverContent align="end" className="flex w-72 flex-col gap-1 p-2">
          {children}
          {columns && (
            <DisplayRow label="Columns">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-(--input-height) text-sm"
                onClick={() => setColumnsOpen(true)}
              >
                <OptionsIcon className="size-3.5" />
                Columns…
                {hiddenColumnCount > 0 && (
                  <span className="text-muted-foreground">
                    {hiddenColumnCount} hidden
                  </span>
                )}
              </Button>
            </DisplayRow>
          )}
        </PopoverContent>
      </Popover>
      {columns && (
        <Overlay
          open={columnsOpen}
          onOpenChange={setColumnsOpen}
          title="Columns"
        >
          {columns}
        </Overlay>
      )}
    </>
  );
}

export function DisplayLayout({
  label,
  options,
  selected,
  onValueChange,
}: {
  label: string;
  options: readonly {
    value: string;
    label: string;
    icon?: Icon;
    reason?: string | null;
  }[];
  selected: string;
  onValueChange: (value: string) => void;
}) {
  const selectedOption = options.find((option) => option.value === selected);
  const SelectedIcon = selectedOption?.icon;
  const viewLabel = selectedOption?.label ?? selected;
  return (
    <DisplayRow label="Layout">
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="outline"
              size="sm"
              className="h-(--input-height) text-sm"
              aria-label={`${label} view: ${viewLabel}`}
            />
          }
        >
          {SelectedIcon && <SelectedIcon className="size-3.5" />}
          {viewLabel}
          <ChevronDownIcon className="size-3.5" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-52">
          {options.map((option) => (
            <DropdownMenuItem
              key={option.value}
              aria-label={`${option.label} view`}
              aria-current={option.value === selected ? "true" : undefined}
              disabled={Boolean(option.reason)}
              onClick={() => onValueChange(option.value)}
            >
              {option.icon && <option.icon className="size-3.5 shrink-0" />}
              <span className="flex min-w-0 flex-col">
                <span>{option.label}</span>
                {option.reason && (
                  <span className="max-w-56 text-xs whitespace-normal text-muted-foreground">
                    {option.reason}
                  </span>
                )}
              </span>
              {option.value === selected && (
                <CheckIcon className="ml-auto size-3.5 shrink-0" />
              )}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </DisplayRow>
  );
}
