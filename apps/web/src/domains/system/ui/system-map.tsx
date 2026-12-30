import { useQuery } from "@tanstack/react-query";
import {
  ConnectionMode,
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  type Node,
  type NodeProps,
  type ReactFlowInstance,
} from "@xyflow/react";
import { cn } from "cn";
import { useRef, useState } from "react";

import "@xyflow/react/dist/style.css";

import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { formatInstant } from "~/lib/date-format";
import { useColorScheme } from "~/lib/hooks/use-appearance";
import { useMediaQuery } from "~/lib/hooks/use-media-query";
import { formatCount } from "~/lib/number-format";
import { Picker } from "~/ui/forms/picker";
import type { Icon } from "~/ui/icon";
import { AgentIcon } from "~/ui/icons/agent.gen";
import { AiIcon } from "~/ui/icons/ai.gen";
import { AppIcon } from "~/ui/icons/app.gen";
import { BranchIcon } from "~/ui/icons/branch.gen";
import { CalendarIcon } from "~/ui/icons/calendar.gen";
import { CodeIcon } from "~/ui/icons/code.gen";
import { DownloadIcon } from "~/ui/icons/download.gen";
import { EmailIcon } from "~/ui/icons/email.gen";
import { FinanceIcon } from "~/ui/icons/finance.gen";
import { FinancialAccountIcon } from "~/ui/icons/financial-account.gen";
import { GraphIcon } from "~/ui/icons/graph.gen";
import { ImageIcon } from "~/ui/icons/image.gen";
import { InboxIcon } from "~/ui/icons/inbox.gen";
import { InfrastructureIcon } from "~/ui/icons/infrastructure.gen";
import { IntegrationIcon } from "~/ui/icons/integration.gen";
import { PhotosIcon } from "~/ui/icons/photos.gen";
import { PipelinesIcon } from "~/ui/icons/pipelines.gen";
import { RecordsIcon } from "~/ui/icons/records.gen";
import { SearchIcon } from "~/ui/icons/search.gen";
import { ServerIcon } from "~/ui/icons/server.gen";
import { ShipmentIcon } from "~/ui/icons/shipment.gen";
import { ShopOrderIcon } from "~/ui/icons/shop-order.gen";
import { StorageIcon } from "~/ui/icons/storage.gen";
import { SyncIcon } from "~/ui/icons/sync.gen";
import { TerminalIcon } from "~/ui/icons/terminal.gen";
import { TimeIcon } from "~/ui/icons/time.gen";
import { VendorIcon } from "~/ui/icons/vendor.gen";
import { WebIcon } from "~/ui/icons/web.gen";
import { WorkIcon } from "~/ui/icons/work.gen";
import { Button } from "~/ui/primitives/button";

import { scheduledJobsQueryOptions } from "./scheduled-jobs";

// Positions stay fixed as metrics arrive so a selected path never moves.
const components = {
  institutions: [
    -470,
    -106,
    FinancialAccountIcon,
    "Banks · card issuers",
    "Posted transactions",
    "Banks and issuers record purchases, transfers, refunds and fees. A posted charge can settle a purchase without identifying the items.",
  ],
  aggregator: [
    -470,
    76,
    IntegrationIcon,
    "Data providers",
    "Account connections",
    "With authorization, financial data providers pass account and transaction history to Monarch.",
  ],
  carrier: [
    -210,
    17,
    ShipmentIcon,
    "Carriers",
    "Delivery updates",
    "Carriers send tracking notices by email. With permission, Chrome can also check a signed-in carrier page.",
  ],
  parcel: [
    24,
    -106,
    ShipmentIcon,
    "Parcel",
    "Tracking sync",
    "Background work reads deliveries and can register eligible tracking numbers in the connected Parcel account.",
  ],
  google: [
    632,
    -106,
    CalendarIcon,
    "Google Calendar",
    "Read-only sync",
    "Calendar access is separate from Gmail. Scheduled jobs import enabled calendars. Changes in Cubby do not write back to Google.",
  ],
  calendar: [
    -225,
    460,
    CalendarIcon,
    "Calendar · Reminders",
    "CalDAV and feeds",
    "Calendar and Reminders can exchange changes over CalDAV. A subscribed webcal feed is read-only.",
  ],
  messages: [
    -470,
    388,
    InboxIcon,
    "Messages",
    "Shortcuts",
    "An Apple Shortcuts automation forwards a received message after the local filter accepts it. Activity counts recorded messages in the last seven days.",
  ],
  photos: [
    -470,
    487,
    PhotosIcon,
    "Photos",
    "Camera and library",
    "Members upload photos for inventory or product identification. Cubby stores originals in R2 and indexes images for search.",
  ],

  apps: [
    -225,
    378,
    AppIcon,
    "Web · Apple · CLI",
    "Clients",
    "Members read and edit records through the web app, iOS, macOS and the CLI.",
  ],
  claude: [
    -225,
    224,
    TerminalIcon,
    "Claude Code",
    "Anthropic",
    "Anthropic’s client can read Monarch and submit financial evidence through Cubby MCP. Its own model session is separate from hosted Pi.",
  ],
  codex: [
    -225,
    300,
    TerminalIcon,
    "Codex",
    "OpenAI",
    "OpenAI’s client can read Monarch and submit evidence through Cubby MCP. Its own calls bypass Cubby’s AI Gateway.",
  ],
  chrome: [
    -225,
    147,
    WebIcon,
    "Chrome Capture",
    "Signed-in tab",
    "The extension reads permitted pages, keeps the store session in Chrome and polls for browser commands.",
  ],
  cron: [
    692,
    12,
    TimeIcon,
    "CronGate",
    "Durable Object",
    "The hourly scheduler checks quiet hours, provider limits and available slots before dispatch.",
  ],
  shop: [
    223,
    -106,
    ShopOrderIcon,
    "Shop",
    "Order evidence",
    "Shop tracks Shopify orders directly and can read tracking emails if the member separately connects an inbox to Shop.",
  ],
  sync: [
    220,
    89,
    SyncIcon,
    "Shop sync",
    "Shop MCP",
    "Cubby retrieves orders and tracking through Shop MCP. It matches Shop evidence to retained Gmail messages and purchases.",
  ],
  api: [
    24,
    353,
    ServerIcon,
    "Pages · API · feeds",
    "Worker",
    "Web pages, operation requests and calendar feeds share Cubby records.",
  ],
  mcp: [
    24,
    251,
    IntegrationIcon,
    "MCP server",
    "Worker",
    "OAuth connects member sessions to Cubby tools.",
  ],
  capture: [
    24,
    147,
    WebIcon,
    "Capture API",
    "Worker",
    "Accepts clips and returns eligible commands to the connected browser.",
  ],
  queue: [
    559,
    89,
    PipelinesIcon,
    "Background jobs",
    "Cloudflare Queue",
    "Delivers Run steps and direct jobs such as cover lookup.",
  ],
  mail: [
    429,
    -106,
    EmailIcon,
    "Gmail",
    "Mail evidence",
    "Gmail and Calendar have separate permissions. Cubby imports mail independently of Shop. The count covers emails processed by completed mail Runs in the preceding hour.",
  ],
  needs: [
    241,
    523,
    WorkIcon,
    "Needs you",
    "Member decisions",
    "Questions that need a member appear in Work. Answers inform the owning operation.",
  ],
  ops: [
    275,
    301,
    RecordsIcon,
    "Cubby operations",
    "Entity kernel",
    "Domain operations validate changes and write through the entity kernel and repositories.",
  ],
  pi: [
    417,
    179,
    AgentIcon,
    "Hosted Pi",
    "Run agent",
    "Pi uses model responses to choose tools. The mail count covers completed mail Runs only.",
  ],
  routing: [
    668,
    174,
    BranchIcon,
    "Model routing",
    "Worker",
    "Cubby selects eligible funding for each model call.",
  ],
  gateway: [
    679,
    264,
    InfrastructureIcon,
    "AI Gateway",
    "Cloudflare",
    "Routes credit and paid calls to the selected provider. Counts include all recorded Gateway calls across Cubby.",
  ],
  monarch: [
    -470,
    262,
    FinanceIcon,
    "Monarch MCP",
    "Financial evidence",
    "Claude Code or Codex reads transactions and submits normalized evidence through Cubby MCP. Cubby has no direct Monarch sync.",
  ],
  merchant: [
    -225,
    -106,
    VendorIcon,
    "Merchants",
    "Orders and receipts",
    "Merchants email receipts. Shopify and Shop Pay orders can appear in Shop directly. Chrome can read an approved store in a signed-in tab.",
  ],
  publicWeb: [
    -225,
    567,
    WebIcon,
    "Public websites",
    "Products and recipes",
    "Cubby can fetch public merchant and recipe pages without the member’s store session.",
  ],
  fetch: [
    24,
    537,
    DownloadIcon,
    "Web fetch",
    "Direct HTTP",
    "Cubby fetches a public page first. A blocked or empty page can trigger Browser Run.",
  ],
  db: [
    365,
    637,
    StorageIcon,
    "Neon Postgres",
    "Via Hyperdrive",
    "Household records, ownership and decisions live in Postgres.",
  ],
  sandbox: [
    468,
    258,
    CodeIcon,
    "Dynamic Workers",
    "Code Mode",
    "Pi runs isolated read scripts without outbound networking. Typed callbacks enforce Run access.",
  ],
  plan: [
    935,
    130,
    AiIcon,
    "ChatGPT plan",
    "Subscription",
    "Eligible requests can use the connected plan directly. Counts include all recorded plan calls across Cubby.",
  ],
  openai: [
    935,
    227,
    AiIcon,
    "OpenAI API",
    "Model calls",
    "The Gateway forwards eligible API requests to OpenAI. Codex is a separate OpenAI client.",
  ],
  anthropic: [
    935,
    354,
    AiIcon,
    "Anthropic API",
    "Claude models",
    "AI Gateway can route requests to Anthropic. Claude Code runs separately on the client.",
  ],
  browser: [
    26,
    449,
    WebIcon,
    "Browser Run",
    "Public pages",
    "Cloudflare renders public product or recipe pages when direct fetches fail. It has no member store session.",
  ],
  r2: [
    478,
    400,
    ImageIcon,
    "R2",
    "Media and files",
    "Stores photos and documents. Object notifications trigger background processing.",
  ],
  search: [
    482,
    530,
    SearchIcon,
    "AI Search",
    "Document index",
    "Indexes documents in R2. Cubby checks results against current records.",
  ],
  ai: [
    677,
    356,
    AiIcon,
    "Workers AI",
    "Embeddings",
    "Produces text and photo embeddings and reranks search candidates.",
  ],
  vectors: [
    687,
    479,
    GraphIcon,
    "Vectorize",
    "Search index",
    "Stores rebuildable vectors for semantic search. The count covers ready photo vectors.",
  ],
} as const;
type Id = keyof typeof components;
const links: [Id, Id, string, ("job" | "both")?][] = [
  ["merchant", "institutions", "Charges and refunds"],
  ["institutions", "aggregator", "Account activity"],
  ["aggregator", "monarch", "Transaction history"],
  ["merchant", "carrier", "Shipments"],
  ["carrier", "mail", "Tracking emails"],
  ["carrier", "chrome", "Approved carrier checks", "both"],
  ["queue", "parcel", "Delivery sync", "both"],
  ["google", "queue", "Read-only calendar sync"],
  ["calendar", "api", "Events and tasks", "both"],
  ["messages", "apps", "Filtered messages"],
  ["photos", "apps", "Selected images"],
  ["apps", "api", "Records and feeds", "both"],
  ["claude", "mcp", "OAuth tools", "both"],
  ["codex", "mcp", "OAuth tools", "both"],
  ["monarch", "claude", "Transaction evidence"],
  ["monarch", "codex", "Transaction evidence"],
  ["merchant", "publicWeb", "Public catalog"],
  ["merchant", "chrome", "Signed-in pages", "both"],
  ["merchant", "shop", "Shopify orders"],
  ["merchant", "mail", "Receipts"],
  ["mail", "shop", "Optional inbox tracking"],
  ["chrome", "capture", "Commands and results", "both"],
  ["api", "ops", "Record access", "both"],
  ["mcp", "ops", "Tool calls", "both"],
  ["capture", "ops", "Clips"],
  ["capture", "pi", "Page reads", "both"],
  ["cron", "queue", "Eligible jobs", "job"],
  ["queue", "pi", "Run steps", "job"],
  ["queue", "ops", "Direct jobs", "job"],
  ["mail", "pi", "Email evidence"],
  ["shop", "sync", "Orders and tracking", "both"],
  ["queue", "sync", "Sync jobs", "job"],
  ["sync", "ops", "Match orders and mail"],
  ["ops", "needs", "Questions and answers", "both"],
  ["pi", "ops", "Tools and results", "both"],
  ["pi", "sandbox", "Read scripts", "both"],
  ["pi", "routing", "Model calls", "both"],
  ["routing", "gateway", "Credits or paid", "both"],
  ["routing", "plan", "Plan calls", "both"],
  ["gateway", "openai", "API calls", "both"],
  ["gateway", "anthropic", "API calls", "both"],
  ["ops", "db", "Records", "both"],
  ["ops", "fetch", "Public page reads", "both"],
  ["fetch", "browser", "Rendering fallback", "both"],
  ["fetch", "publicWeb", "Public HTML", "both"],
  ["browser", "publicWeb", "Rendered page", "both"],
  ["ops", "r2", "Files", "both"],
  ["r2", "search", "Index documents", "job"],
  ["ops", "ai", "Text and photos", "job"],
  ["ai", "vectors", "Embeddings"],
];

type MapNode = Node<
  {
    icon: Icon;
    name: string;
    caption: string;
    active: boolean;
    onSelect: () => void;
  },
  "component"
>;
type SystemNode = MapNode | Node<{ label: string }, "boundary">;
function ComponentNode({ data }: NodeProps<MapNode>) {
  return (
    <>
      {Object.values(Position).map((position) => (
        <Handle
          key={position}
          type="source"
          id={position}
          position={position}
          className="!opacity-0"
        />
      ))}
      <Button
        variant="outline"
        aria-pressed={data.active}
        onClick={data.onSelect}
        className={cn(
          "h-auto w-44 cursor-pointer flex-col gap-0 rounded-lg border bg-card px-2 py-2 text-center text-foreground",
          data.active
            ? "border-primary bg-well ring-1 ring-primary"
            : "border-border hover:border-primary",
        )}
      >
        <span className="inline-flex items-center gap-1.5 text-sm font-semibold">
          <data.icon aria-hidden="true" className="size-4 text-primary" />
          {data.name}
        </span>
        <span className="text-sm text-muted-foreground tabular-nums">
          {data.caption}
        </span>
      </Button>
    </>
  );
}
const nodeTypes = {
  component: ComponentNode,
  boundary: ({ data }: NodeProps<Node<{ label: string }, "boundary">>) => (
    <div className="size-full rounded-2xl border border-primary/30 bg-primary/5 px-4 py-2 text-base font-semibold text-primary">
      {data.label}
    </div>
  ),
};
const groups = {
  googleAccount: {
    label: "Google account",
    x: 412,
    y: -148,
    width: 414,
    height: 117,
  },
  cloudflare: { label: "Cloudflare", x: 0, y: 0, width: 880, height: 606 },
  clients: { label: "Your devices", x: -244, y: 104, width: 214, height: 430 },
  openaiServices: { label: "OpenAI", x: 915, y: 86, width: 216, height: 226 },
};
function parentOf(id: Id): keyof typeof groups | undefined {
  switch (id) {
    case "mail":
    case "google":
      return "googleAccount";
    case "calendar":
    case "apps":
    case "chrome":
    case "claude":
    case "codex":
      return "clients";
    case "openai":
    case "plan":
      return "openaiServices";
    case "messages":
    case "photos":
    case "institutions":
    case "aggregator":
    case "carrier":
    case "parcel":
    case "merchant":
    case "publicWeb":
    case "monarch":
    case "shop":
    case "anthropic":
    case "db":
      return undefined;
    default:
      return "cloudflare";
  }
}

const ids = Object.keys(components) as Id[];
function edgesFor(active: Id) {
  return links.map(([source, target, label, kind]) => {
    const [x, y] = components[source],
      [tx, ty] = components[target];
    const catalog = source === "merchant" && target === "publicWeb";
    const storePage = source === "merchant" && target === "chrome";
    const merchantLink =
      source === "merchant" && (target === "mail" || target === "shop");
    const parcelSync = target === "parcel";

    const vertical =
      (source === "pi" && target === "ops") ||
      source === "cron" ||
      (source === "queue" && target === "pi") ||
      parcelSync ||
      Math.abs(y - ty) > Math.abs(x - tx);
    const sameSide = storePage
      ? Position.Right
      : catalog
        ? Position.Left
        : merchantLink
          ? Position.Top
          : undefined;
    const [sourceSide, targetSide] = vertical
      ? y < ty
        ? [Position.Bottom, Position.Top]
        : [Position.Top, Position.Bottom]
      : x < tx
        ? [Position.Right, Position.Left]
        : [Position.Left, Position.Right];
    const intoOperations =
      target === "ops" && (source === "capture" || source === "queue");
    const highlighted = source === active || target === active;
    const color = highlighted ? "var(--primary)" : "var(--muted-foreground)";
    const arrow = { type: MarkerType.ArrowClosed, color };
    return {
      id: source + "-" + target,
      source,
      target,
      ariaLabel: label,
      sourceHandle: sameSide ?? sourceSide,
      targetHandle:
        source === "carrier" && target === "mail"
          ? Position.Bottom
          : (sameSide ?? (intoOperations ? Position.Top : targetSide)),
      pathOptions: merchantLink
        ? { offset: target === "mail" ? 75 : 26 }
        : catalog
          ? { offset: 42 }
          : undefined,
      type: sameSide || parcelSync ? "smoothstep" : "default",
      markerEnd: arrow,
      markerStart: kind === "both" ? arrow : undefined,
      style: {
        stroke: color,
        strokeWidth: highlighted ? 2 : 1.4,
        strokeDasharray: kind === "job" ? "5 4" : undefined,
        opacity: highlighted ? 1 : 0.55,
      },
    };
  });
}

const MAP_MODES = [
  { value: "diagram", label: "Diagram" },
  { value: "list", label: "Component list" },
] as const;

export default function SystemMap() {
  const narrow = useMediaQuery("(max-width: 900px)");
  const colorScheme = useColorScheme();
  const [mode, setMode] = useState<"diagram" | "list">("diagram");
  const [active, setActive] = useState<Id>("pi");
  const flow = useRef<ReactFlowInstance<SystemNode> | null>(null);
  const sources = useQuery(observability.sourcesOverview.queryOptions({}));
  const schedule = useQuery(scheduledJobsQueryOptions());
  const data = sources.data?.data;
  const mail = data?.mailImportQueue;
  const jobs = schedule.data?.schedulerAvailable ? schedule.data.jobs : null;
  const status = useQuery(workQueue.status.queryOptions({}));
  const usage = useQuery(ai.usageSummary.queryOptions({ days: 1 }));
  const calls = (transport: "gateway" | "chatgpt") =>
    formatCount(
      usage.data?.items.reduce(
        (sum, row) => sum + (row.transport === transport ? row.count : 0),
        0,
      ) ?? 0,
    ) + " calls / 24h";
  const metrics: Partial<Record<Id, string>> = {
    ...(status.data?.needsYouCount != null && {
      needs: formatCount(status.data.needsYouCount) + " open questions",
    }),
    ...(usage.data && { gateway: calls("gateway"), plan: calls("chatgpt") }),
    ...(mail && {
      mail: formatCount(mail.lastHourCompletedEmails) + " emails in 1h",
      pi: formatCount(mail.lastHourCompletedRuns) + " mail runs in 1h",
    }),
    ...(data && {
      shop: formatCount(data.shopTimeline.connectedMembers) + " connected",
      parcel: formatCount(data.parcelTimeline.connectedMembers) + " connected",
      google:
        formatCount(data.googleCalendarTimeline.enabledCalendars) + " enabled",
      messages:
        formatCount(data.messageIntakeTimeline.last7Days.recorded) +
        " recorded / 7d",

      vectors:
        formatCount(data.attachmentSearch.photoVectorsReady) +
        " photos indexed",
    }),
    ...(jobs && { cron: formatCount(jobs.length) + " scheduled jobs" }),
  };
  const nodes: SystemNode[] = [
    ...Object.entries(groups).map(
      ([id, { label, x, y, width, height }]): SystemNode => ({
        id,
        type: "boundary",
        selectable: false,
        focusable: false,
        position: { x, y },
        style: { width, height, pointerEvents: "none" },
        data: { label },
      }),
    ),
    ...ids.map((id): MapNode => {
      const [x, y, icon, name, caption] = components[id];
      const parentId = parentOf(id);
      const origin = parentId ? groups[parentId] : { x: 0, y: 0 };
      return {
        id,
        type: "component",
        position: { x: x - origin.x, y: y - origin.y },
        parentId,
        ariaLabel: name,
        focusable: false,
        selectable: false,
        data: {
          icon,
          name,
          caption: metrics[id] ?? caption,
          active: id === active,
          onSelect: () => select(id),
        },
      };
    }),
  ];
  const selected = components[active];
  const select = (id: Id, focus = false) => {
    setActive(id);
    if (mode !== "diagram") return;
    const [x, y] = components[id];
    const current = flow.current;
    if (current && (focus || narrow || current.getZoom() < 0.75))
      void current.setCenter(x + 88, y + 30, { zoom: 1 });
  };
  const activeEdges = links.filter(([a, b]) => a === active || b === active);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-3">
          <Picker
            mode="segmented"
            label="System map presentation"
            compact
            options={MAP_MODES}
            value={mode}
            onValueChange={(value) => {
              if (value === "diagram" || value === "list") {
                if (value === "list") flow.current = null;
                setMode(value);
              }
            }}
          />
          <span>Solid → data　 Dashed ⇢ jobs　 ↔ request and reply</span>
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={
            status.isFetching ||
            sources.isFetching ||
            schedule.isFetching ||
            usage.isFetching
          }
          onClick={() => {
            void status.refetch();
            void usage.refetch();
            void sources.refetch();
            void schedule.refetch();
          }}
        >
          Refresh activity
        </Button>
      </div>
      {mode === "diagram" ? (
        <div className="h-[40dvh] min-h-72 overflow-hidden rounded-lg border border-border bg-muted/20 md:h-[clamp(420px,70dvh,880px)]">
          <ReactFlow<SystemNode>
            nodes={nodes}
            edges={edgesFor(active)}
            nodeTypes={nodeTypes}
            forceColorMode={colorScheme}
            onInit={(instance) => {
              flow.current = instance;
            }}
            fitView
            fitViewOptions={{
              padding: "2.15%",
              maxZoom: narrow ? 1 : 1.15,
              nodes: narrow ? [{ id: active }] : undefined,
            }}
            minZoom={0.2}
            maxZoom={2}
            nodesDraggable={false}
            nodesConnectable={false}
            edgesFocusable={false}
            deleteKeyCode={null}
            zoomOnScroll={false}
            preventScrolling={false}
            connectionMode={ConnectionMode.Loose}
          >
            <Background />
            <Controls showInteractive={false} />
          </ReactFlow>
        </div>
      ) : (
        <div
          className="overflow-hidden rounded-lg border border-hairline-soft"
          aria-label="System components and dependencies"
        >
          <ul className="divide-y divide-hairline-soft">
            {ids.map((id) => {
              const [, , IconComponent, name, caption] = components[id];
              const edgeCount = links.filter(
                ([a, b]) => a === id || b === id,
              ).length;
              const isSelected = id === active;
              const boundary = parentOf(id);
              return (
                <li key={id}>
                  <button
                    type="button"
                    aria-current={isSelected ? "true" : undefined}
                    onClick={() => select(id, true)}
                    className={cn(
                      "flex w-full flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2 text-left text-sm transition-colors outline-none hover:bg-well focus-visible:ring-2 focus-visible:ring-ring",
                      isSelected && "bg-well",
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <IconComponent
                        aria-hidden="true"
                        className="size-4 shrink-0 text-primary"
                      />
                      <span className="font-medium text-foreground">
                        {name}
                      </span>
                      {boundary ? (
                        <span className="text-xs text-muted-foreground">
                          {groups[boundary].label}
                        </span>
                      ) : null}
                    </span>
                    <span className="flex items-center gap-3 font-mono text-xs text-muted-foreground tabular-nums">
                      <span>{metrics[id] ?? caption}</span>
                      <span>
                        {edgeCount} {edgeCount === 1 ? "edge" : "edges"}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      <section aria-live="polite" className="space-y-2">
        <div className="flex flex-wrap items-baseline gap-3">
          <h2 className="text-base font-semibold">{selected[3]}</h2>
          <span className="text-sm tabular-nums">
            {metrics[active] ?? selected[4]}
          </span>
        </div>
        <p className="text-sm">{selected[5]}</p>
        {active === "institutions" && data && (
          <p className="text-sm tabular-nums">
            {formatCount(data.bankBalanceSheet.unmatchedCount)} unmatched
            transactions across all bank and card imports
          </p>
        )}
        {active === "needs" && status.data?.needsYouCount == null && (
          <p>
            {status.isPending
              ? "Loading questions…"
              : "Question count unavailable"}
          </p>
        )}
        {mail && (active === "pi" || active === "mail") && (
          <p className="text-sm tabular-nums">
            {formatCount(mail.activeRuns)} active mail runs ·{" "}
            {formatCount(mail.readyToImport)} emails ready to import
          </p>
        )}

        <div className="space-y-1">
          <h3 className="text-xs font-medium text-muted-foreground">
            Connected edges ({activeEdges.length})
          </h3>
          <ul className="flex flex-wrap gap-x-4 gap-y-1">
            {activeEdges.map(([a, b, label, kind]) => {
              const other = a === active ? b : a;
              const direction =
                kind === "both" ? "↔" : a === active ? "→" : "←";
              const edgeType =
                kind === "job"
                  ? "job"
                  : kind === "both"
                    ? "request/reply"
                    : "data";
              return (
                <li key={`${a}-${b}-${label}`}>
                  <Button
                    variant="link"
                    size="sm"
                    onClick={() => select(other, true)}
                  >
                    {direction} {components[other][3]} · {label} ({edgeType})
                  </Button>
                </li>
              );
            })}
          </ul>
        </div>
      </section>
      <p className="text-xs text-muted-foreground">
        {sources.isPending
          ? "Loading sources…"
          : data && sources.data?.meta.computedAt
            ? "Sources as of " +
              formatInstant(sources.data.meta.computedAt, "dateShortTime") +
              " PT"
            : "Source activity unavailable"}
        {" · "}
        {schedule.isPending
          ? "Loading schedule…"
          : jobs && schedule.data
            ? "Schedule as of " +
              formatInstant(schedule.data.observedAt, "dateShortTime") +
              " PT"
            : "Schedule unavailable"}
        {" · "}
        {usage.isPending
          ? "Loading AI usage…"
          : usage.data
            ? "AI usage read " +
              formatInstant(usage.dataUpdatedAt, "clock") +
              " PT"
            : "AI usage unavailable"}
        {(status.isRefetchError ||
          sources.isRefetchError ||
          schedule.isRefetchError ||
          usage.isRefetchError) &&
          " · Refresh failed. Showing previous readings."}
      </p>
    </div>
  );
}
