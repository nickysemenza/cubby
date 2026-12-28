import type { ConnectedRecordsOutput } from "@cubby/schemas/connected-records";
import type { MonthlyExpenseSpend } from "@cubby/schemas/entity-detail-data";
import type { EntityReportOut, ReportSlot } from "@cubby/schemas/entity-report";
import { createContext, useContext } from "react";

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
