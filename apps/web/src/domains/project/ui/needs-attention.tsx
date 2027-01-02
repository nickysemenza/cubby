import type {
  ProjectAttentionItem,
  ProjectAttentionType,
} from "@cubby/schemas/project";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { Link } from "@tanstack/react-router";

import { AttentionInputStatus } from "~/domains/project/ui/attention-input-status";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import type { Icon } from "~/ui/icon";
import { BlockedIcon } from "~/ui/icons/blocked.gen";
import { LengthIcon } from "~/ui/icons/length.gen";
import { MoneyIcon } from "~/ui/icons/money.gen";
import { PendingIcon } from "~/ui/icons/pending.gen";
import { ProductCategoryIcon } from "~/ui/icons/product-category.gen";
import { ScheduledIcon } from "~/ui/icons/scheduled.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { attentionEvidence } from "./attention-presentation";

/**
 * Server-side rule metadata per {@link ProjectAttentionType} — icon, group
 * title, and a static (Tailwind-scannable, never templated) icon className.
 * Rendered in this fixed order (most-actionable first), not insertion order,
 * so the section reads the same regardless of what the server happened to
 * push first.
 */
type AttentionGroupItem<T extends ProjectAttentionType> = Extract<
  ProjectAttentionItem,
  { type: T }
>;

type AttentionGroupConfig<
  T extends ProjectAttentionType = ProjectAttentionType,
> = {
  type: T;
  icon: Icon;
  iconClassName: string;
  title: (
    group: readonly [AttentionGroupItem<T>, ...AttentionGroupItem<T>[]],
  ) => string;
};

const attentionGroup = <T extends ProjectAttentionType>(
  config: AttentionGroupConfig<T>,
) => config;

const ATTENTION_GROUPS = [
  attentionGroup({
    type: "overdue_task",
    icon: ScheduledIcon,
    iconClassName: "size-3.5 text-urgency",
    title: (group) => countLabel(group.length, "overdue task"),
  }),
  attentionGroup({
    type: "blocked_work",
    icon: BlockedIcon,
    iconClassName: "size-3.5 text-warning-ink",
    title: (group) =>
      `${countLabel(group.length, "project")} blocked with no next action`,
  }),
  attentionGroup({
    type: "stalled_project",
    icon: WarningIcon,
    iconClassName: "size-3.5 text-warning-ink",
    title: (group) =>
      `${countLabel(group.length, "stalled project")} (no activity in ${group[0].facts.thresholdDays} days)`,
  }),
  attentionGroup({
    type: "past_due_planned_expense",
    icon: PendingIcon,
    iconClassName: "size-3.5 text-warning-ink",
    title: (group) => `${countLabel(group.length, "planned expense")} past due`,
  }),
  attentionGroup({
    type: "missing_budget",
    icon: MoneyIcon,
    iconClassName: "size-3.5 text-warning-ink",
    title: (group) =>
      `${countLabel(group.length, "project")} missing a cost estimate`,
  }),
  attentionGroup({
    type: "spend_below_estimate",
    icon: MoneyIcon,
    iconClassName: "size-3.5 text-muted-foreground",
    title: (group) =>
      `${countLabel(group.length, "done project")} with spend under ${group[0].facts.thresholdPercent}% of estimate`,
  }),
  attentionGroup({
    type: "unclassified_expense",
    icon: ProductCategoryIcon,
    iconClassName: "size-3.5 text-muted-foreground",
    title: (group) => countLabel(group.length, "unclassified expense"),
  }),
  attentionGroup({
    type: "date_window_drift",
    icon: LengthIcon,
    iconClassName: "size-3.5 text-muted-foreground",
    title: (group) =>
      `${countLabel(group.length, "project date window")} hiding work`,
  }),
] as const;

// A missing group makes the byType lookup and insertion below reject that rule.
type AttentionGroupType = (typeof ATTENTION_GROUPS)[number]["type"];

function groupTitle<T extends ProjectAttentionType>(
  config: AttentionGroupConfig<T>,
  group: readonly ProjectAttentionItem[],
): string {
  const [first, ...rest] = group;
  return config.title([
    first as AttentionGroupItem<T>,
    ...(rest as AttentionGroupItem<T>[]),
  ]);
}

/**
 * Server-driven Needs Attention — every item is precomputed by
 * `computeAttentionItems` (repo/project/attention.ts), including the
 * household-local "today" used for overdue/stalled detection. This component
 * only groups by `type` and renders.
 */
export function NeedsAttention({
  items,
  incompleteCount = 0,
}: {
  items: ProjectAttentionItem[];
  incompleteCount?: number;
}) {
  if (items.length === 0)
    return <AttentionInputStatus count={incompleteCount} />;

  const byType = new Map<AttentionGroupType, ProjectAttentionItem[]>();
  for (const item of items) {
    const group = byType.get(item.type);
    if (group) group.push(item);
    else byType.set(item.type, [item]);
  }

  return (
    <Panel
      tone="warning"
      headingAs="h2"
      title={
        <span className="inline-flex items-center gap-2 text-warning-ink">
          <WarningIcon aria-hidden className="size-4 shrink-0" />
          Needs attention ({formatCount(items.length)})
        </span>
      }
    >
      <Stack gap="sm">
        <AttentionInputStatus count={incompleteCount} />
        {ATTENTION_GROUPS.map((entry) => {
          const { type, icon: Icon, iconClassName } = entry;
          const group = byType.get(type);
          if (!group) return null;
          return (
            <AttentionGroup
              key={type}
              icon={<Icon className={iconClassName} />}
              title={groupTitle(entry as AttentionGroupConfig, group)}
            >
              {group.map((item) => (
                <Row key={item.key} align="start" gap="sm" className="text-xs">
                  <Link
                    to={item.href}
                    className="min-w-0 flex-1 break-words hover:underline"
                    title={item.description}
                  >
                    <span className="font-medium">{item.name}</span>
                    <span className="ml-2 text-muted-foreground">
                      {attentionEvidence(item)}
                    </span>
                  </Link>
                  {item.date && (
                    <span className="shrink-0 text-muted-foreground">
                      <DateDisplay start={item.date} end={null} />
                    </span>
                  )}
                  {item.amount != null && (
                    <span className="shrink-0 text-muted-foreground">
                      {formatCurrency(item.amount)}
                    </span>
                  )}
                </Row>
              ))}
            </AttentionGroup>
          );
        })}
      </Stack>
    </Panel>
  );
}

function AttentionGroup({
  icon,
  title,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <Disclosure
      summary={
        <span className="inline-flex items-center gap-2">
          {icon}
          {title}
        </span>
      }
    >
      <Stack gap="xs">{children}</Stack>
    </Disclosure>
  );
}
