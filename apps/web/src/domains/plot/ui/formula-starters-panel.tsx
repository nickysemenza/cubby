import type { PlotDomain } from "@cubby/schemas/plot";
import { cn } from "cn";
import { useMemo, useState } from "react";

import { formatCount } from "~/lib/number-format";
import { CheckIcon } from "~/ui/icons/check.gen";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronUpIcon } from "~/ui/icons/chevron-up.gen";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { EditIcon } from "~/ui/icons/edit.gen";
import { SearchIcon } from "~/ui/icons/search.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Input } from "~/ui/primitives/input";
import { Tabs, TabsList, TabsTrigger } from "~/ui/primitives/tabs";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  SHIPPED_PLOT_STARTERS,
  encodeStarterUrlState,
  filterPlotStarters,
  formatFormulaExpression,
  type PlotFormulaStarter,
  type StarterUrlSearchParams,
} from "./formula-schema-bridge";
import { PLOT_DOMAIN_ICONS } from "./plot-icons";

export interface FormulaStartersPanelProps {
  readonly activeStarterId?: string | null;
  readonly healthAuthorized: boolean;
  readonly onSelectStarter: (starter: PlotFormulaStarter) => void;
  readonly onEditCopy: (starter: PlotFormulaStarter) => void;
  readonly onCopyStarterLink?: (
    starter: PlotFormulaStarter,
    params: StarterUrlSearchParams,
  ) => void;
  readonly className?: string;
}

const DOMAIN_TABS: ReadonlyArray<{ id: PlotDomain | "all"; label: string }> = [
  { id: "all", label: "All" },
  { id: "shipments", label: "Shipping" },
  { id: "finance", label: "Money" },
  { id: "health", label: "Health" },
  { id: "coaching", label: "Coaching" },
  { id: "household", label: "Home" },
  { id: "kitchen", label: "Kitchen" },
  { id: "garden", label: "Garden" },
  { id: "system", label: "System" },
];

export function FormulaStartersPanel({
  activeStarterId,
  healthAuthorized,
  onSelectStarter,
  onEditCopy,
  onCopyStarterLink,
  className,
}: FormulaStartersPanelProps) {
  const [selectedDomain, setSelectedDomain] = useState<PlotDomain | "all">(
    "all",
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [expandedCalcId, setExpandedCalcId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const visibleTabs = useMemo(() => {
    return DOMAIN_TABS.filter((tab) => {
      if (!healthAuthorized && (tab.id === "health" || tab.id === "coaching")) {
        return false;
      }
      return true;
    }).map((tab) => {
      const count = filterPlotStarters({
        domain: tab.id,
        healthAuthorized,
      }).length;
      return { ...tab, count };
    });
  }, [healthAuthorized]);

  const starters = useMemo(
    () =>
      filterPlotStarters({
        domain: selectedDomain,
        query: searchQuery,
        healthAuthorized,
      }),
    [selectedDomain, searchQuery, healthAuthorized],
  );

  const handleCopyLink = (starter: PlotFormulaStarter) => {
    const encoded = encodeStarterUrlState({
      starterId: starter.id,
      granularity: starter.granularity,
      compare: starter.compare,
      layout: starter.layout,
      series: starter.series,
      formulas: starter.formulas,
    });
    onCopyStarterLink?.(starter, encoded.params);
    setCopiedId(starter.id);
    setTimeout(() => {
      setCopiedId((prev) => (prev === starter.id ? null : prev));
    }, 1800);
  };

  return (
    <section
      aria-label="Starter library"
      className={cn(
        "rounded-sheet border border-border bg-sheet p-4 text-foreground",
        className,
      )}
    >
      <Stack gap="md">
        <Row justify="between" gap="sm" wrap>
          <div className="relative min-w-48 flex-1">
            <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-foreground-secondary" />
            <Input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={`Search ${formatCount(SHIPPED_PLOT_STARTERS.length)} starter recipes…`}
              aria-label="Search starter recipes"
              className="pl-8"
            />
          </div>
        </Row>

        <Tabs
          value={selectedDomain}
          onValueChange={(value) =>
            setSelectedDomain(value as PlotDomain | "all")
          }
        >
          <TabsList variant="line">
            {visibleTabs.map((tab) => (
              <TabsTrigger key={tab.id} value={tab.id} count={tab.count}>
                {tab.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>

        {starters.length === 0 ? (
          <div className="rounded-well border border-border bg-well px-3 py-4 text-xs text-foreground-secondary">
            No starters match "{searchQuery}". Clear the search or switch to All
            domains.
          </div>
        ) : (
          <ul className="divide-y divide-border">
            {starters.map((starter) => {
              const Icon = PLOT_DOMAIN_ICONS[starter.domain];
              const isActive = activeStarterId === starter.id;
              const isCalcOpen = expandedCalcId === starter.id;
              const hasFormula = starter.formulas.length > 0;

              return (
                <li
                  key={starter.id}
                  className={cn(
                    "py-2.5 first:pt-0 last:pb-0",
                    isActive && "-mx-2 rounded-control bg-fill-1/60 px-2",
                  )}
                >
                  <Row justify="between" gap="sm" wrap>
                    <div className="min-w-0 flex-1">
                      <Row gap="xs" wrap>
                        <Icon className="size-3.5 shrink-0 text-foreground-secondary" />
                        <button
                          type="button"
                          onClick={() => onSelectStarter(starter)}
                          className="text-left text-sm font-medium text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        >
                          {starter.title}
                        </button>
                        {hasFormula && (
                          <Badge variant="plum" size="xs">
                            Formula
                          </Badge>
                        )}
                        <Badge
                          variant="outline"
                          size="xs"
                          className="font-mono tabular-nums"
                        >
                          {starter.granularity} ·{" "}
                          {formatCount(starter.defaultDays)}d
                        </Badge>
                      </Row>
                      <p className="mt-0.5 text-xs text-foreground-secondary">
                        {starter.description}
                      </p>
                    </div>

                    <Row gap="xs" wrap className="shrink-0">
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() =>
                          setExpandedCalcId(isCalcOpen ? null : starter.id)
                        }
                        aria-expanded={isCalcOpen}
                      >
                        {isCalcOpen ? (
                          <ChevronUpIcon className="size-3" />
                        ) : (
                          <ChevronDownIcon className="size-3" />
                        )}
                        Show calculation
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => onEditCopy(starter)}
                      >
                        <EditIcon className="size-3" />
                        Edit a copy
                      </Button>
                      {onCopyStarterLink && (
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={() => handleCopyLink(starter)}
                        >
                          {copiedId === starter.id ? (
                            <CheckIcon className="size-3" />
                          ) : (
                            <CopyIcon className="size-3" />
                          )}
                          {copiedId === starter.id ? "Copied" : "Copy link"}
                        </Button>
                      )}
                    </Row>
                  </Row>

                  {isCalcOpen && (
                    <div className="mt-2 rounded-well border border-border bg-well px-3 py-2 text-xs">
                      <Stack gap="xs">
                        {starter.formulas.length > 0 ? (
                          starter.formulas.map((f) => (
                            <div key={f.id}>
                              <span className="font-medium text-foreground">
                                {f.label}:{" "}
                              </span>
                              <span className="font-mono text-foreground-secondary">
                                {formatFormulaExpression(f.expression)}
                              </span>
                            </div>
                          ))
                        ) : (
                          <div className="text-foreground-secondary">
                            Direct series query (no derived formula):
                          </div>
                        )}
                        <div className="flex flex-wrap gap-1.5">
                          {starter.series.map((s) => (
                            <Badge
                              key={`${starter.id}:${s.seriesKey ?? s.metric}:${s.groupBy ?? ""}`}
                              variant="secondary"
                              size="xs"
                              className="font-mono"
                            >
                              {s.seriesKey ?? s.metric} = {s.metric}
                              {s.groupBy ? ` by ${s.groupBy}` : ""}
                            </Badge>
                          ))}
                        </div>
                      </Stack>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Stack>
    </section>
  );
}
