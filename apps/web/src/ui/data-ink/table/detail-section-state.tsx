import { type ReactNode, createContext, useContext, useEffect } from "react";

/** Loaded row counts inform the band's gutter and its ghost state; pending
 * reads report undefined. Reporting outside a band is a safe no-op. */
export const SectionCountContext = createContext<
  ((count: number | undefined) => void) | null
>(null);

export function useSectionCount(count: number | undefined) {
  const setCount = useContext(SectionCountContext);
  useEffect(() => {
    setCount?.(count);
    return () => setCount?.(undefined);
  }, [setCount, count]);
}

/** A resolved empty body turns its band into a ghost cell; loading and errors
 * must report false. */
export const SectionEmptyContext = createContext<
  ((empty: boolean) => void) | null
>(null);
export function useSectionEmpty(empty: boolean) {
  const report = useContext(SectionEmptyContext);
  useEffect(() => {
    report?.(empty);
    return () => report?.(false);
  }, [report, empty]);
}

/**
 * The band's total under its count in the gutter ("$24.00"): money this
 * record owns. Pending reads report undefined. Outside a band it is a safe
 * no-op.
 */
export const SectionTotalContext = createContext<
  ((total: string | undefined) => void) | null
>(null);
export function useSectionTotal(total: string | undefined) {
  const report = useContext(SectionTotalContext);
  useEffect(() => {
    report?.(total || undefined);
    return () => report?.(undefined);
  }, [report, total]);
}

/** The route every row of a band shares, printed once in its gutter: "via Expenses". */
export const SectionPathContext = createContext<
  ((path: string | undefined) => void) | null
>(null);
export function useSectionPath(path: string | undefined) {
  const report = useContext(SectionPathContext);
  useEffect(() => {
    report?.(path || undefined);
    return () => report?.(undefined);
  }, [report, path]);
}

/** What a band reports to its page: list bands carry a row count (0
 * included); other bands only report emptiness. */
export interface SectionIndexState {
  empty: boolean;
  count: number | undefined;
}
export const SectionIndexRegistryContext = createContext<
  ((id: string, state: SectionIndexState | undefined) => void) | null
>(null);

/** The band a component renders in. */
export interface BandState {
  empty: boolean;
  count: number | undefined;
  /** The band is the only one its dedicated tab draws, so it may fill the page. */
  solo?: boolean;
  toolbarActions?: ReactNode;
}
export const BandContext = createContext<BandState | null>(null);
export const useBand = () => useContext(BandContext);
