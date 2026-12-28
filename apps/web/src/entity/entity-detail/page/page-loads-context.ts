import type { ConnectedRecordsOutput } from "@cubby/schemas/connected-records";
import type { MonthlyExpenseSpend } from "@cubby/schemas/entity-detail-data";
import type { EntityReportOut, ReportSlot } from "@cubby/schemas/entity-report";
import {
  createContext,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";

import type { SectionLoadReport } from "../detail-slots";

export interface SharedReportEntry {
  isPending: boolean;
  isError: boolean;
  isSuccess: boolean;
  error: unknown;
  report: EntityReportOut | undefined;
  refetch: () => void;
}

export interface SharedRecordsEntry {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  data: ConnectedRecordsOutput | undefined;
  refetch: () => void;
}

export interface SharedChartEntry {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  data: MonthlyExpenseSpend | undefined;
  refetch: () => void;
}

export interface PageLoadsContextValue {
  reportOf: (slot: ReportSlot) => SharedReportEntry | undefined;
  recordsOf: (viewKey: string) => SharedRecordsEntry | undefined;
  chartOf: (viewKey: string) => SharedChartEntry | undefined;
  reportSectionLoad: (sectionId: string, load: SectionLoadReport) => void;
}

const PageLoadsContext = createContext<PageLoadsContextValue | null>(null);
const PageSectionReporterContext = createContext<{
  sectionId: string;
  reportLoad: (load: SectionLoadReport) => void;
  handledFailure: boolean;
  /** The money its rows add up to, worded for the heading. */
  reportTotal?: (total: string | undefined) => void;
} | null>(null);

export const PageLoadsProvider = PageLoadsContext.Provider;
export const PageSectionReporterProvider = PageSectionReporterContext.Provider;

export const usePageReport = (
  slot: ReportSlot,
): SharedReportEntry | undefined =>
  useContext(PageLoadsContext)?.reportOf(slot);

export const usePageRecords = (
  viewKey: string,
): SharedRecordsEntry | undefined =>
  useContext(PageLoadsContext)?.recordsOf(viewKey);

export const usePageChart = (viewKey: string): SharedChartEntry | undefined =>
  useContext(PageLoadsContext)?.chartOf(viewKey);

export const usePageSectionReporter = () =>
  useContext(PageSectionReporterContext);

/**
 * The record page's loads, for the header drawn above them. The page publishes
 * after each render, so the header reads what the sections read and never asks
 * again.
 */
class PublishedPageLoads {
  private current: PageLoadsContextValue | null = null;
  private readonly listeners = new Set<() => void>();

  readonly get = () => this.current;
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  publish(loads: PageLoadsContextValue | null) {
    this.current = loads;
    for (const listener of this.listeners) listener();
  }
}

const PublishedPageLoadsContext = createContext<PublishedPageLoads | null>(
  null,
);
export const PublishedPageLoadsProvider = PublishedPageLoadsContext.Provider;
export const usePublishedPageLoadsStore = () =>
  useState(() => new PublishedPageLoads())[0];

/** `loads` is null in an inspector, which has no header of its own to serve. */
export function usePublishPageLoads(loads: PageLoadsContextValue | null) {
  const store = useContext(PublishedPageLoadsContext);
  useEffect(() => {
    if (loads) store?.publish(loads);
  });
}

const unsubscribed = () => () => {};
const nothing = () => null;

/** Undefined where no record page sits below; null until it has rendered. */
export function usePublishedPageLoads():
  | PageLoadsContextValue
  | null
  | undefined {
  const store = useContext(PublishedPageLoadsContext);
  const loads = useSyncExternalStore(
    store?.subscribe ?? unsubscribed,
    store?.get ?? nothing,
    nothing,
  );
  return store === null ? undefined : loads;
}
