import type { ReportBlock } from "@cubby/schemas/entity-report";
import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";

import { CORE_ATTRIBUTE_ICONS } from "~/entity/generated/core-attribute-icons.gen";
import { ENTITY_ICONS } from "~/entity/generated/entity-icon-data.gen";
import { registerAttributeIcons } from "~/ui/domain/attribute-icon";
import type { Icon } from "~/ui/icon";
import { AccountIcon } from "~/ui/icons/account.gen";
import { ActivityIcon } from "~/ui/icons/activity.gen";
import { ApproveIcon } from "~/ui/icons/approve.gen";
import { BlockedIcon } from "~/ui/icons/blocked.gen";
import { CalendarIcon } from "~/ui/icons/calendar.gen";
import { CaloriesIcon } from "~/ui/icons/calories.gen";
import { CodeIcon } from "~/ui/icons/code.gen";
import { ContributionsIcon } from "~/ui/icons/contributions.gen";
import { ErrorIcon } from "~/ui/icons/error.gen";
import { ExcludedIcon } from "~/ui/icons/excluded.gen";
import { FileImportIcon } from "~/ui/icons/file-import.gen";
import { FlowIcon } from "~/ui/icons/flow.gen";
import { ListIcon } from "~/ui/icons/list.gen";
import { NoMatchIcon } from "~/ui/icons/no-match.gen";
import { OverdueIcon } from "~/ui/icons/overdue.gen";
import { PendingIcon } from "~/ui/icons/pending.gen";
import { PeopleIcon } from "~/ui/icons/people.gen";
import { ReceiptIcon } from "~/ui/icons/receipt.gen";
import { RecordsIcon } from "~/ui/icons/records.gen";
import { RefundIcon } from "~/ui/icons/refund.gen";
import { RiskIcon } from "~/ui/icons/risk.gen";
import { ScheduledIcon } from "~/ui/icons/scheduled.gen";
import { ShoppingListIcon } from "~/ui/icons/shopping-list.gen";
import { SyncIcon } from "~/ui/icons/sync.gen";
import { TargetIcon } from "~/ui/icons/target.gen";
import { TimeIcon } from "~/ui/icons/time.gen";
import { TransferIcon } from "~/ui/icons/transfer.gen";
import { TrendIcon } from "~/ui/icons/trend.gen";
import { UnknownIcon } from "~/ui/icons/unknown.gen";
import { UpdateIcon } from "~/ui/icons/update.gen";
import { VerifiedIcon } from "~/ui/icons/verified.gen";
import { WaitingIcon } from "~/ui/icons/waiting.gen";
import { WalletIcon } from "~/ui/icons/wallet.gen";
import { WeightIcon } from "~/ui/icons/weight.gen";

/**
 * Report, totals and timeline figure glyphs beyond the eager core and entity
 * sets: every name a server report builder or list total names, so a figure
 * never draws the text fallback.
 */
const FIGURE_ICONS = {
  account: AccountIcon,
  activity: ActivityIcon,
  approve: ApproveIcon,
  blocked: BlockedIcon,
  calendar: CalendarIcon,
  calories: CaloriesIcon,
  code: CodeIcon,
  contributions: ContributionsIcon,
  error: ErrorIcon,
  excluded: ExcludedIcon,
  fileImport: FileImportIcon,
  flow: FlowIcon,
  list: ListIcon,
  noMatch: NoMatchIcon,
  overdue: OverdueIcon,
  pending: PendingIcon,
  people: PeopleIcon,
  receipt: ReceiptIcon,
  records: RecordsIcon,
  refund: RefundIcon,
  risk: RiskIcon,
  scheduled: ScheduledIcon,
  shoppingList: ShoppingListIcon,
  sync: SyncIcon,
  target: TargetIcon,
  time: TimeIcon,
  transfer: TransferIcon,
  trend: TrendIcon,
  unknown: UnknownIcon,
  update: UpdateIcon,
  verified: VerifiedIcon,
  waiting: WaitingIcon,
  wallet: WalletIcon,
  weight: WeightIcon,
} as const satisfies Partial<Record<CrossPlatformIconName, Icon>>;

registerAttributeIcons(FIGURE_ICONS);

const drawable = (name: string): name is CrossPlatformIconName =>
  Object.hasOwn(FIGURE_ICONS, name) ||
  Object.hasOwn(CORE_ATTRIBUTE_ICONS, name) ||
  Object.hasOwn(ENTITY_ICONS, name);

type StatsFigure = Extract<ReportBlock, { kind: "stats" }>["figures"][number];

const FORMAT_ICONS = {
  money: "money",
  count: "number",
  text: "info",
} as const satisfies Record<StatsFigure["format"], CrossPlatformIconName>;

/**
 * A server report figure's attribute icon: the builder's `icon` when this
 * client draws it, else its format's (money, a count, a worded verdict).
 */
export function reportFigureIcon(
  figure: Pick<StatsFigure, "icon" | "format">,
): CrossPlatformIconName {
  return figure.icon && drawable(figure.icon)
    ? figure.icon
    : FORMAT_ICONS[figure.format];
}

/** A declared list total's icon from its format, then the entity it counts. */
export function listTotalIcon(total: {
  id: string;
  format?: string;
}): CrossPlatformIconName {
  const format = total.format ?? "integer";
  if (format === "currency" || format === "signedCurrency") return "money";
  if (/weight|grams/iu.test(format)) return "weight";
  if (/calorie|kcal/iu.test(format)) return "calories";
  if (/purchase/iu.test(total.id)) return "purchase";
  if (/expense/iu.test(total.id)) return "expense";
  return "number";
}

const TIMELINE_STAT_ICONS: Readonly<Record<string, CrossPlatformIconName>> = {
  records: "records",
  events: "activity",
  audit: "history",
  products: "product",
  movements: "transfer",
  spent: "expense",
  recovered: "refund",
  netCost: "money",
  unknown: "unknown",
};

/** A timeline figure's icon by its stable key; unknown keys read as counts. */
export const timelineStatIcon = (key: string): CrossPlatformIconName =>
  TIMELINE_STAT_ICONS[key] ?? "number";
