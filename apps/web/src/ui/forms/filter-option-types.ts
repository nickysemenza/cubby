import type { PickerRecordSource } from "~/ui/forms/combobox-types";
import type { PickerOption } from "~/ui/forms/picker-option";

export interface DeferredFilterOptionSource {
  options: PickerOption[];
  onActivate: (selectedIds?: readonly string[]) => void;
  onSearchChange?: (query: string) => void;
  isLoading: boolean;
  hasNextPage?: boolean;
  isFetchingNextPage?: boolean;
  onLoadMore?: () => void;
  error?: string | null;
  onRetry?: () => void;

  /** A roster of one entity's records: its pickers run in record mode. */
  records?: PickerRecordSource;
}

export type RuntimeFilterOptionSource =
  | PickerOption[]
  | DeferredFilterOptionSource;

export type RuntimeFilterOptions = Record<string, RuntimeFilterOptionSource>;

export const filterOptionItems = (
  source: RuntimeFilterOptionSource | undefined,
): PickerOption[] => (Array.isArray(source) ? source : (source?.options ?? []));

export const deferredFilterOptionSource = (
  source: RuntimeFilterOptionSource | undefined,
): DeferredFilterOptionSource | undefined =>
  source && !Array.isArray(source) ? source : undefined;

/** The `FilterConfig` controls a deferred roster drives. */
export const deferredRosterControls = (
  source: DeferredFilterOptionSource | undefined,
) => ({
  onActivate: source?.onActivate,
  onSearchChange: source?.onSearchChange,
  isLoading: source?.isLoading,
  hasNextPage: source?.hasNextPage,
  isFetchingNextPage: source?.isFetchingNextPage,
  onLoadMore: source?.onLoadMore,
  error: source?.error,
  onRetry: source?.onRetry,

  records: source?.records,
});
