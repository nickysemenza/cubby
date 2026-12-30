import type {
  ProjectAttentionItem,
  ProjectAttentionType,
} from "@cubby/schemas/project";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { Link } from "@tanstack/react-router";

import { AttentionInputStatus } from "~/domains/project/ui/attention-input-status";
import { formatCurrency } from "~/lib/number-format";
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
const ATTENTION_GROUPS = [
  {
    type: "overdue_task",
    icon: ScheduledIcon,
    iconClassName: "size-3.5 text-destructive",
    title: (group) => countLabel(group.length, "overdue task"),
  },
  {
    type: "blocked_work",
    icon: BlockedIcon,
    iconClassName: "size-3.5 text-warning",
    title: (group) =>
      `${countLabel(group.length, "project")} blocked with no next action`,
  },
  {
    type: "stalled_project",
    icon: WarningIcon,
    iconClassName: "size-3.5 text-warning",
    title: (group) => {
      const first = group[0];
      const days =
        first?.type === "stalled_project" ? first.facts.thresholdDays : 30;
      return `${countLabel(group.length, "stalled project")} (no activity in ${days} days)`;
    },
  },
  {
    type: "past_due_planned_expense",
    icon: PendingIcon,
    iconClassName: "size-3.5 text-warning",
    title: (group) => `${countLabel(group.length, "planned expense")} past due`,
  },
  {
    type: "missing_budget",
    icon: MoneyIcon,
    iconClassName: "size-3.5 text-warning",
    title: (group) =>
      `${countLabel(group.length, "project")} missing a cost estimate`,
  },
  {
    type: "spend_below_estimate",
    icon: MoneyIcon,
    iconClassName: "size-3.5 text-muted-foreground",
    title: (group) => {
      const first = group[0];
      const percent =
        first?.type === "spend_below_estimate"
          ? first.facts.thresholdPercent
          : 10;
      return `${countLabel(group.length, "done project")} with spend under ${percent}% of estimate`;
    },
  },
  {
    type: "unclassified_expense",
    icon: ProductCategoryIcon,
    iconClassName: "size-3.5 text-muted-foreground",
    title: (group) => countLabel(group.length, "unclassified expense"),
  },
  {
    type: "date_window_drift",
    icon: LengthIcon,
    iconClassName: "size-3.5 text-muted-foreground",
    title: (group) =>
      `${countLabel(group.length, "project date window")} hiding work`,
  },
] as const satisfies readonly {
  type: ProjectAttentionType;
  icon: Icon;
  iconClassName: string;
  title: (group: readonly ProjectAttentionItem[]) => string;
}[];

// A missing group makes the byType lookup and insertion below reject that rule.
type AttentionGroupType = (typeof ATTENTION_GROUPS)[number]["type"];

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
    <Panel tone="warning" render={<Stack />}>
      <Row
        align="center"
        gap="sm"
        className="text-sm font-medium text-warning-ink"
      >
        <WarningIcon className="size-4" />
        Needs Attention ({items.length})
      </Row>

      <AttentionInputStatus count={incompleteCount} />
      {ATTENTION_GROUPS.map(({ type, icon: Icon, iconClassName, title }) => {
        const group = byType.get(type);
        if (!group) return null;
        return (
          <AttentionGroup
            key={type}
            icon={<Icon className={iconClassName} />}
            title={title(group)}
          >
            {group.map((item) => (
              <Row key={item.key} align="center" gap="sm" className="text-xs">
                <Link
                  to={item.href}
                  className="min-w-0 truncate hover:underline"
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
