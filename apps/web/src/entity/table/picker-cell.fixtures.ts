import { fireEvent, screen, within } from "@testing-library/react";
import { vi } from "vite-plus/test";

import type { ComboboxItem } from "~/ui/forms/combobox-types";

import type { SearchProviderProps } from "../picker/with-search-hook";

export function createStaticSearchProvider<T extends string>(
  items: ComboboxItem<T>[],
) {
  return function StubSearchProvider({ children }: SearchProviderProps<T>) {
    return children({
      items,
      onSearchChange: vi.fn(),
      isLoading: false,
      onOpenChange: vi.fn(),
    });
  };
}

export const openCombobox = () => {
  // The editor auto-opens the dropdown on mount (autoFocus). Only click to open
  // when it isn't already open — a click while open would toggle it shut.
  if (!document.querySelector("[data-combobox-popup]")) {
    fireEvent.click(screen.getByRole("combobox"));
  }
};

/** Click a row inside the portaled dropdown, scoped to the popup because the
 * display trigger stays mounted during editing (overlay model). */
export const clickDropdownItem = (name: string) => {
  const popup = document.querySelector("[data-combobox-popup]");
  if (!(popup instanceof HTMLElement)) throw new Error("dropdown not open");
  fireEvent.click(within(popup).getByRole("option", { name }));
};
