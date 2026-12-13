import { PreviewCard } from "@base-ui/react/preview-card";
import { Toggle } from "@base-ui/react/toggle";
import { BellIcon } from "@phosphor-icons/react/dist/csr/Bell";
import { CheckCircleIcon } from "@phosphor-icons/react/dist/csr/CheckCircle";
import { CopyIcon } from "@phosphor-icons/react/dist/csr/Copy";
import { InfoIcon } from "@phosphor-icons/react/dist/csr/Info";
import { MagnifyingGlassIcon } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { PackageIcon } from "@phosphor-icons/react/dist/csr/Package";
import { PencilSimpleIcon } from "@phosphor-icons/react/dist/csr/PencilSimple";
import { TrashIcon } from "@phosphor-icons/react/dist/csr/Trash";
import { WarningCircleIcon } from "@phosphor-icons/react/dist/csr/WarningCircle";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { use, useId, useRef, useState } from "react";
import { toast } from "sonner";

import { copyTextWithToast } from "~/lib/clipboard";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { Picker } from "~/ui/forms/picker";
import { ActionChip, ActionGlyph } from "~/ui/primitives/action-chip";
import { Alert, AlertDescription, AlertTitle } from "~/ui/primitives/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "~/ui/primitives/alert-dialog";
import { Avatar, AvatarFallback } from "~/ui/primitives/avatar";
import { BackgroundRefreshStatus } from "~/ui/primitives/background-refresh-status";
import { Badge } from "~/ui/primitives/badge";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "~/ui/primitives/breadcrumb";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { CloudflareIcon } from "~/ui/primitives/cloudflare";
import {
  CodeBlock,
  CodeBlockContent,
  CodeBlockHeader,
  PayloadBlock,
} from "~/ui/primitives/code-block";
import {
  CommandDialog,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "~/ui/primitives/command";
import { Description } from "~/ui/primitives/description";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSubmenu,
  DropdownMenuSubmenuContent,
  DropdownMenuSubmenuTrigger,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";
import { EmptyState } from "~/ui/primitives/empty-state";
import { BooleanValue, EnumPill } from "~/ui/primitives/enum-pill";
import { ErrorDetails, ErrorDetailsBody } from "~/ui/primitives/error-details";
import { openErrorDetailsDialog } from "~/ui/primitives/error-details-store";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import {
  ExternalLinkIcon,
  ExternalLinkText,
} from "~/ui/primitives/external-link";
import { Eyebrow } from "~/ui/primitives/eyebrow";
import { Field, FieldError, FieldLabel } from "~/ui/primitives/field";
import {
  getHoverableMeasureUnitIcon,
  tryFormatAmount,
} from "~/ui/primitives/format-amount";
import {
  HighlightMatch,
  splitHighlightTerms,
} from "~/ui/primitives/highlight-match";
import { HoverCard, HoverCardContent } from "~/ui/primitives/hover-card";
import { InlineTextDiff } from "~/ui/primitives/inline-text-diff";
import { Input } from "~/ui/primitives/input";
import { InputGroup, InputGroupAddon } from "~/ui/primitives/input-group";
import JsonRenderer from "~/ui/primitives/json-renderer";
import { Kbd, KbdGroup } from "~/ui/primitives/kbd";
import { KeyHint } from "~/ui/primitives/key-hint";
import { Label } from "~/ui/primitives/label";
import {
  ActionFailureNotice,
  InlineLoadFailure,
  LoadFailureView,
} from "~/ui/primitives/load-failure";
import { LoadingLine } from "~/ui/primitives/loading-line";
import {
  DashboardSectionLoading,
  DetailSpecPlateLoading,
  ListLoadingSkeleton,
} from "~/ui/primitives/loading-skeletons";
import { NoneValue } from "~/ui/primitives/none-value";
import { Pill } from "~/ui/primitives/pill";
import {
  LazyPopover,
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "~/ui/primitives/popover";
import { countedProgress, ProgressMeter } from "~/ui/primitives/progress-meter";
import { ProgressStepStrip } from "~/ui/primitives/progress-step-strip";
import { QueryRefreshStatus } from "~/ui/primitives/query-refresh-status";
import { QuerySection } from "~/ui/primitives/query-section";
import { RouteErrorComponent } from "~/ui/primitives/route-error";
import { RouteNotFound } from "~/ui/primitives/route-not-found";
import { Separator } from "~/ui/primitives/separator";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Toaster } from "~/ui/primitives/sonner";
import { Spinner } from "~/ui/primitives/spinner";
import { StatusText } from "~/ui/primitives/status-text";
import { Switch } from "~/ui/primitives/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "~/ui/primitives/tabs";
import { Textarea } from "~/ui/primitives/textarea";
import { toggleVariants } from "~/ui/primitives/toggle";
import {
  LazyTooltip,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "~/ui/primitives/tooltip";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "~/ui/primitives/trace";
import { Overlay } from "~/ui/surfaces/overlay";

import { useFixture, usePane } from "./sandbox-context";
import {
  Demo,
  OverlayDemo,
  type SpecimenRenderers,
  StaticMenuItem,
  StaticOverlay,
} from "./specimen-kit";

const BUTTON_VARIANTS = [
  "default",
  "outline",
  "secondary",
  "ghost",
  "destructive",
  "link",
] as const;
const BADGE_VARIANTS = [
  "default",
  "outline",
  "secondary",
  "info",
  "warning",
  "destructive",
  "positive",
  "plum",
  "slate",
  "signal",
  "urgency",
] as const;
const ALERTS = [
  {
    variant: "default",
    icon: InfoIcon,
    title: "Pantry count is a week old",
  },
  { variant: "info", icon: InfoIcon, title: "Prices update overnight" },
  { variant: "success", icon: CheckCircleIcon, title: "Receipt filed" },
  { variant: "warning", icon: WarningCircleIcon, title: "Running low" },
  {
    variant: "destructive",
    icon: WarningCircleIcon,
    title: "Couldn't sync the receipt",
  },
  { variant: "signal", icon: BellIcon, title: "Needs you" },
] as const;

function ButtonSpecimen() {
  const f = useFixture();
  return (
    <div className="space-y-4">
      <Demo label="Variants">
        {BUTTON_VARIANTS.map((variant) => (
          <Button key={variant} variant={variant}>
            {variant === "default" ? "Restock" : variant}
          </Button>
        ))}
      </Demo>
      <Demo label="Sizes">
        <Button size="xs">Extra small</Button>
        <Button size="sm">Small</Button>
        <Button>Default</Button>
        <Button size="lg">Large</Button>
        <Button size="icon-sm" variant="outline" aria-label="Edit">
          <PencilSimpleIcon />
        </Button>
        <Button size="icon" variant="outline" aria-label="Copy">
          <CopyIcon />
        </Button>
      </Demo>
      <Demo label="States">
        <Button disabled>Disabled</Button>
        <Button variant="outline">
          <Spinner size="sm" /> Saving…
        </Button>
        <Button variant="secondary" className="max-w-64 truncate">
          Restock {f.productShort}
        </Button>
      </Demo>
    </div>
  );
}

function BadgeSpecimen() {
  const f = useFixture();
  return (
    <div className="space-y-4">
      <Demo label="Tones">
        {BADGE_VARIANTS.map((variant) => (
          <Badge key={variant} variant={variant}>
            {variant === "signal"
              ? "Needs you"
              : variant === "urgency"
                ? "2 days left"
                : variant}
          </Badge>
        ))}
      </Demo>
      <Demo label="Sizes and radius">
        <Badge size="xs">xs</Badge>
        <Badge size="sm">sm</Badge>
        <Badge>default</Badge>
        <Badge size="lg">lg</Badge>
        <Badge radius="full" variant="info">
          full
        </Badge>
        <Badge variant="secondary" className="max-w-56 truncate">
          {f.vendorName}
        </Badge>
      </Demo>
    </div>
  );
}

function PillSpecimen() {
  const f = useFixture();
  return (
    <Demo label="Modes">
      <Pill>{f.tags[0]}</Pill>
      <Pill mode="suggestion">Suggested: {f.tags[1]}</Pill>
      <Pill className="max-w-56 truncate">{f.locationPath}</Pill>
    </Demo>
  );
}

const CATEGORIES = [
  "Produce",
  "Dairy",
  "Pantry",
  "Bakery",
  "Household",
  "Hardware",
  "Garden",
  "Other",
] as const;

function EnumPillSpecimen() {
  return (
    <div className="space-y-4">
      <Demo label="Status stages">
        {(
          ["needs_you", "working", "waiting", "stuck", "done", "ended"] as const
        ).map((stage) => (
          <EnumPill key={stage} optionRole="status" stage={stage}>
            {stage.replace("_", " ")}
          </EnumPill>
        ))}
      </Demo>
      <Demo label="Categories">
        {CATEGORIES.map((category, index) => (
          <EnumPill
            key={category}
            color={`var(--category-${index + 1})`}
            description={`${category} aisle`}
          >
            {category}
          </EnumPill>
        ))}
      </Demo>
      <Demo label="BooleanValue: default and custom labels">
        <BooleanValue value />
        <BooleanValue value={false} />
        <BooleanValue value trueLabel="In stock" falseLabel="Out of stock" />
        <BooleanValue
          value={false}
          trueLabel="In stock"
          falseLabel="Out of stock"
        />
      </Demo>
    </div>
  );
}

function ActionChipSpecimen() {
  return (
    <Demo label="Outcomes">
      {(["create", "link", "change", "remove"] as const).map((outcome) => (
        <span key={outcome} className="inline-flex items-center gap-2">
          <ActionGlyph outcome={outcome} />
          <ActionChip outcome={outcome}>{outcome}</ActionChip>
        </span>
      ))}
    </Demo>
  );
}

function AlertSpecimen() {
  const f = useFixture();
  return (
    <Demo label="Variants, with icons" stack>
      {ALERTS.map(({ variant, icon: Icon, title }) => (
        <Alert key={variant} variant={variant} className="min-w-0">
          <Icon />
          <AlertTitle className="break-words">{title}</AlertTitle>
          <AlertDescription className="[overflow-wrap:anywhere]">
            {f.sentence}
          </AlertDescription>
        </Alert>
      ))}
    </Demo>
  );
}

function AvatarSpecimen() {
  return (
    <div className="space-y-4">
      <Demo label="Sizes">
        <Avatar size="sm">
          <AvatarFallback>AL</AvatarFallback>
        </Avatar>
        <Avatar>
          <AvatarFallback>JR</AvatarFallback>
        </Avatar>
        <Avatar size="lg">
          <AvatarFallback>MW</AvatarFallback>
        </Avatar>
      </Demo>
    </div>
  );
}

function BreadcrumbSpecimen() {
  const f = useFixture();
  return (
    <Breadcrumb>
      <BreadcrumbList>
        <BreadcrumbItem>
          <BreadcrumbLink href="#ui-specimen-breadcrumb">Pantry</BreadcrumbLink>
        </BreadcrumbItem>
        <BreadcrumbSeparator />
        <BreadcrumbItem>
          <BreadcrumbLink href="#ui-specimen-breadcrumb">
            Shelf B
          </BreadcrumbLink>
        </BreadcrumbItem>
        <BreadcrumbSeparator />
        <BreadcrumbItem>
          <BreadcrumbPage className="max-w-72 truncate">
            {f.productName}
          </BreadcrumbPage>
        </BreadcrumbItem>
      </BreadcrumbList>
    </Breadcrumb>
  );
}

function TabsSpecimen() {
  const f = useFixture();
  return (
    <div className="space-y-4">
      {(["default", "line"] as const).map((variant) => (
        <Demo key={variant} label={`variant="${variant}"`} stack>
          <Tabs defaultValue="all">
            <TabsList variant={variant}>
              <TabsTrigger value="all">All</TabsTrigger>
              <TabsTrigger value="recipes" count={f.count}>
                Recipes
              </TabsTrigger>
              <TabsTrigger value="purchases" count={0}>
                Purchases
              </TabsTrigger>
            </TabsList>
            <TabsContent value="all" className="pt-2 text-sm">
              Overview of {f.productShort}
            </TabsContent>
            <TabsContent value="recipes" className="pt-2 text-sm">
              Recipes using it
            </TabsContent>
            <TabsContent value="purchases" className="pt-2 text-sm">
              No purchases yet
            </TabsContent>
          </Tabs>
        </Demo>
      ))}
    </div>
  );
}

function ToggleSpecimen() {
  return (
    <Demo label="Variants and sizes">
      <Toggle aria-label="Notify" defaultPressed className={toggleVariants()}>
        <BellIcon />
      </Toggle>
      <Toggle className={toggleVariants({ variant: "outline" })}>
        Outlined
      </Toggle>
      <Toggle className={toggleVariants({ size: "sm" })}>Small</Toggle>
      <Toggle className={toggleVariants({ size: "lg", variant: "outline" })}>
        Large
      </Toggle>
      <Toggle className={toggleVariants()} disabled>
        Disabled
      </Toggle>
    </Demo>
  );
}

function ToggleGroupSpecimen() {
  const [period, setPeriod] = useState<string | null>("week");
  return (
    <Picker
      mode="segmented"
      label="Time range"
      options={[
        { value: "day", label: "Day" },
        { value: "week", label: "Week" },
        { value: "month", label: "Month" },
      ]}
      value={period}
      onValueChange={setPeriod}
    />
  );
}

function SwitchSpecimen() {
  return (
    <Demo label="Sizes and states">
      <Label className="gap-2">
        <Switch defaultChecked /> On
      </Label>
      <Label className="gap-2">
        <Switch /> Off
      </Label>
      <Label className="gap-2">
        <Switch size="sm" defaultChecked /> Small
      </Label>
      <Label className="gap-2">
        <Switch disabled /> Disabled
      </Label>
    </Demo>
  );
}

function CheckboxSpecimen() {
  return (
    <Demo label="States">
      <Label className="gap-2">
        <Checkbox defaultChecked /> Checked
      </Label>
      <Label className="gap-2">
        <Checkbox /> Unchecked
      </Label>
      <Label className="gap-2">
        <Checkbox indeterminate /> Mixed
      </Label>
      <Label className="gap-2">
        <Checkbox disabled /> Disabled
      </Label>
    </Demo>
  );
}

function LabelSpecimen() {
  const id = useId();
  return (
    <div className="grid max-w-xs gap-1.5">
      <Label htmlFor={id}>Shelf name</Label>
      <Input id={id} defaultValue="Shelf B" />
    </div>
  );
}

function InputSpecimen() {
  const f = useFixture();
  return (
    <Demo label="States" stack className="max-w-sm">
      <Input aria-label="Name" placeholder="Name" />
      <Input aria-label="Product" defaultValue={f.productName} />
      <Input aria-label="Invalid" aria-invalid defaultValue="Invalid value" />
      <Input aria-label="Disabled" disabled defaultValue="Disabled" />
      <Input aria-label="Attach file" type="file" />
    </Demo>
  );
}

function InputGroupSpecimen() {
  const priceRef = useRef<HTMLInputElement>(null);
  return (
    <Demo label="Addons" stack className="max-w-sm">
      <InputGroup>
        <InputGroupAddon>
          <MagnifyingGlassIcon />
        </InputGroupAddon>
        <input
          data-slot="input-group-control"
          className="w-full min-w-0 bg-transparent text-sm outline-none"
          aria-label="Search pantry"
          placeholder="Search…"
        />
        <InputGroupAddon align="inline-end">
          <Kbd>⌘K</Kbd>
        </InputGroupAddon>
      </InputGroup>
      <InputGroup>
        <InputGroupAddon>$</InputGroupAddon>
        <input
          data-slot="input-group-control"
          className="w-full min-w-0 bg-transparent text-sm outline-none"
          aria-label="Price"
          ref={priceRef}
          defaultValue="18.49"
        />
        <InputGroupAddon align="inline-end">
          <Button
            variant="ghost"
            aria-label="Copy price"
            size="icon-xs"
            onClick={() => {
              const price = priceRef.current?.value;
              if (price) void copyTextWithToast(price, "Copied price");
            }}
          >
            <CopyIcon />
          </Button>
        </InputGroupAddon>
      </InputGroup>
      <InputGroup>
        <textarea
          data-slot="input-group-control"
          className="w-full min-w-0 bg-transparent px-2 pt-2 text-sm outline-none"
          aria-label="Note"
          placeholder="Write a note…"
        />
        <InputGroupAddon align="block-end">Optional</InputGroupAddon>
      </InputGroup>
    </Demo>
  );
}

function TextareaSpecimen() {
  const f = useFixture();
  return (
    <Textarea
      aria-label="Notes"
      className="max-w-md"
      defaultValue={f.sentence}
    />
  );
}

function FieldSpecimen() {
  const id = useId();
  return (
    <fieldset className="max-w-md">
      <legend className="mb-2 font-medium">Storage</legend>
      <div className="grid gap-3">
        <Field>
          <FieldLabel htmlFor={`${id}-shelf`}>Shelf</FieldLabel>
          <Input id={`${id}-shelf`} defaultValue="Shelf B" />
          <Description size="xs">Where the item lives now.</Description>
        </Field>
        <Field data-invalid>
          <FieldLabel htmlFor={`${id}-qty`}>Quantity</FieldLabel>
          <Input id={`${id}-qty`} aria-invalid defaultValue="-2" />
          <FieldError errors={[{ message: "Quantity can't be negative." }]} />
        </Field>
        <Field orientation="horizontal">
          <Checkbox
            id={`${id}-check`}
            defaultChecked
            aria-describedby={`${id}-check-description`}
          />
          <div>
            <FieldLabel htmlFor={`${id}-check`}>Track expiry</FieldLabel>
            <Description size="xs" id={`${id}-check-description`}>
              Remind before it lapses.
            </Description>
          </div>
        </Field>
      </div>
    </fieldset>
  );
}

function KbdSpecimen() {
  return (
    <Demo label="Keys and groups">
      <Kbd>⌘</Kbd>
      <Kbd>K</Kbd>
      <KbdGroup>
        <Kbd>⌘</Kbd>
        <Kbd>Enter</Kbd>
      </KbdGroup>
      <Kbd>Space</Kbd>
      <Kbd>Esc</Kbd>
    </Demo>
  );
}

function KeyHintSpecimen() {
  return (
    <Demo label="Hints">
      <KeyHint keys={["J", "K"]}>Move</KeyHint>
      <KeyHint keys={["Space"]}>Peek</KeyHint>
      <KeyHint keys={["⌘", "Enter"]}>Open dossier</KeyHint>
    </Demo>
  );
}

function EyebrowSpecimen() {
  return (
    <div>
      <Eyebrow>Pantry · Products</Eyebrow>
      <p className="text-lg font-semibold">{useFixture().productName}</p>
    </div>
  );
}

function DescriptionSpecimen() {
  const f = useFixture();
  return (
    <Demo label="Sizes" stack className="[overflow-wrap:anywhere]">
      <Description>{f.sentence}</Description>
      <Description size="xs">{f.sentence}</Description>
    </Demo>
  );
}

function StatusTextSpecimen() {
  return (
    <Demo label="Tones">
      <StatusText tone="positive">Saved</StatusText>
      <StatusText tone="warning">Running low</StatusText>
      <StatusText tone="destructive">Failed to sync</StatusText>
      <StatusText tone="muted">Last checked 2 min ago</StatusText>
    </Demo>
  );
}

function NoneValueSpecimen() {
  return (
    <Demo label="Absent values">
      <span className="text-sm">
        Brand: <NoneValue />
      </span>
      <span className="text-sm">
        Expiry: <NoneValue title="No expiry recorded" />
      </span>
    </Demo>
  );
}

function HighlightMatchSpecimen() {
  const f = useFixture();
  return (
    <p className="text-sm">
      <HighlightMatch
        text={f.productName}
        terms={splitHighlightTerms("olive oil")}
      />
    </p>
  );
}

function InlineTextDiffSpecimen() {
  const f = useFixture();
  return (
    <Demo label="Inline and wrapped" stack>
      <InlineTextDiff before="Olive oil" after={f.productName} />
      <InlineTextDiff before="Shelf A" after={f.locationPath} wrap />
    </Demo>
  );
}

function ExternalLinkSpecimen() {
  const f = useFixture();
  return (
    <Demo label="Icon and text">
      <ExternalLinkIcon href={f.url} label="Open product page" />
      <ExternalLinkText href={f.url}>Product page</ExternalLinkText>
      <span className="max-w-64 min-w-0">
        <ExternalLinkText href={f.url} truncate>
          {f.url}
        </ExternalLinkText>
      </span>
    </Demo>
  );
}

function SeparatorSpecimen() {
  return (
    <div className="space-y-3 text-sm">
      <p>Above</p>
      <Separator />
      <div className="flex h-5 items-center gap-3">
        <span>Left</span>
        <Separator orientation="vertical" />
        <span>Right</span>
      </div>
    </div>
  );
}

function TableSpecimen() {
  const f = useFixture();
  const rows = [
    { name: f.productName, place: f.locationPath, qty: f.count },
    { name: "Basmati rice", place: "Pantry / Bin 2", qty: 3 },
  ];
  return (
    <Table>
      <caption>Pantry stock</caption>
      <TableHeader>
        <TableRow>
          <TableHead>Item</TableHead>
          <TableHead>Place</TableHead>
          <TableHead className="text-right">Qty</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={row.name}>
            <TableCell className="max-w-64 truncate">{row.name}</TableCell>
            <TableCell className="max-w-64 truncate">{row.place}</TableCell>
            <TableCell className="text-right font-mono tabular-nums">
              {row.qty}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
      <TableFooter>
        <TableRow>
          <TableCell colSpan={2}>Total</TableCell>
          <TableCell className="text-right font-mono tabular-nums">
            {rows.reduce((sum, row) => sum + row.qty, 0)}
          </TableCell>
        </TableRow>
      </TableFooter>
    </Table>
  );
}

function CodeBlockSpecimen() {
  const f = useFixture();
  return (
    <Demo label="Code and payload" stack className="max-w-xl">
      <CodeBlock>
        <CodeBlockHeader label="SQL" value="select 1;" />
        <CodeBlockContent>select name, qty from inventory;</CodeBlockContent>
      </CodeBlock>
      <PayloadBlock
        label="Payload"
        value={{ name: f.productName, qty: f.count, tags: f.tags }}
      />
    </Demo>
  );
}

function JsonRendererSpecimen() {
  const f = useFixture();
  return (
    <JsonRenderer
      pretty
      input={{
        product: { name: f.productName, tags: f.tags },
        stock: { qty: f.count, unit: "bottle" },
      }}
    />
  );
}

function TraceSpecimen() {
  return (
    <Trace>
      <TraceLine>
        <TraceIcon>
          <PackageIcon />
        </TraceIcon>
        <TraceTitle>Read receipt</TraceTitle>
        <TraceDescription>3 lines matched</TraceDescription>
      </TraceLine>
      <TraceLine status="running">
        <TraceIcon>
          <Spinner size="sm" />
        </TraceIcon>
        <TraceTitle>Matching products</TraceTitle>
      </TraceLine>
      <TraceLine status="error">
        <TraceTitle>Price lookup failed</TraceTitle>
      </TraceLine>
      <TraceLine status="pending">
        <TraceTitle>Reconcile ledger</TraceTitle>
      </TraceLine>
      <TraceCollapsible defaultOpen>
        <TraceCollapsibleTrigger>Raw steps</TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          <p className="text-xs text-muted-foreground">step 1 → step 2</p>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}

function FormatAmountSpecimen() {
  return (
    <Demo label="Known and unknown units">
      {["g", "cup", "glorp"].map((unit) => (
        <span key={unit} className="inline-flex items-center gap-1 text-sm">
          {unit} {getHoverableMeasureUnitIcon(unit)}
        </span>
      ))}
      <span className="font-mono text-sm">
        {tryFormatAmount({ value: 1.5, unit: "cup" })}
      </span>
    </Demo>
  );
}

function CloudflareIconSpecimen() {
  return (
    <span className="inline-flex size-8 items-center justify-center">
      <CloudflareIcon />
    </span>
  );
}

function SpinnerSpecimen() {
  return (
    <Demo label="Sizes">
      <Spinner size="sm" />
      <Spinner />
      <Spinner size="md" />
      <Spinner size="lg" />
    </Demo>
  );
}

function SkeletonSpecimen() {
  return (
    <div className="flex max-w-sm items-center gap-3">
      <Skeleton className="size-10 rounded-full" />
      <div className="grid flex-1 gap-2">
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-3 w-1/2" />
      </div>
    </div>
  );
}

function LoadingLineSpecimen() {
  return (
    <Demo label="Alignments" stack>
      <LoadingLine label="Loading labels…" />
      <LoadingLine label="Loading the pantry…" align="center" />
    </Demo>
  );
}

function LoadingSkeletonsSpecimen() {
  return (
    <div className="grid gap-4 lg:grid-cols-3">
      <ListLoadingSkeleton count={3} />
      <DetailSpecPlateLoading label="Loading product" />
      <DashboardSectionLoading label="Loading spend" sections={2} />
    </div>
  );
}

function ProgressMeterSpecimen() {
  const f = useFixture();
  return (
    <Demo
      label="Row, block, indeterminate and paused"
      stack
      className="max-w-md"
    >
      <ProgressMeter
        variant="row"
        value={countedProgress({ done: 4, total: 9, unit: "photos" })}
      />
      <ProgressMeter
        value={countedProgress({
          done: 31,
          total: 48,
          unit: "receipts",
          failed: 3,
          active: 2,
        })}
        note="3 failed"
      />
      <ProgressMeter
        value={countedProgress({ done: f.count, total: null, unit: "emails" })}
      />
      <ProgressMeter
        paused
        value={countedProgress({ done: 6, total: 10, unit: "items" })}
      />
    </Demo>
  );
}

function ProgressStepStripSpecimen() {
  return (
    <ProgressStepStrip
      steps={[
        { key: "read", label: "Read", state: "completed" },
        { key: "match", label: "Match", state: "active", detail: "3 of 8" },
        { key: "price", label: "Price", state: "error" },
        { key: "file", label: "File", state: "pending" },
      ]}
    />
  );
}

function EmptyStateSpecimen() {
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <EmptyState
        size="inline"
        action={
          <Button size="sm" variant="link">
            Add one
          </Button>
        }
      >
        No purchases yet.
      </EmptyState>
      <EmptyState
        size="page"
        icon={PackageIcon}
        description="Products you buy or receive show up here."
        action={<Button variant="outline">Add product</Button>}
      >
        No products yet
      </EmptyState>
    </div>
  );
}

const sampleError = new Error(
  "The pantry service returned 503 while reading shelves.",
);

function ErrorDisplaySpecimen() {
  return (
    <Demo label="Titled, retryable and bare" stack>
      <ErrorDisplay error={sampleError} title="shelves" onRetry={() => {}} />
      <ErrorDisplay error={sampleError} />
    </Demo>
  );
}

function LoadFailureSpecimen() {
  return (
    <Demo label="View, inline and action" stack>
      <LoadFailureView title="spend" error={sampleError} onRetry={() => {}} />
      <InlineLoadFailure error={sampleError} onRetry={() => {}} />
      <ActionFailureNotice
        title="Couldn't sync"
        error={sampleError}
        onRetry={() => {}}
      />
    </Demo>
  );
}

function ErrorDetailsSpecimen() {
  return (
    <Demo label="Toast action and dialog body" stack>
      <ErrorDetails error={sampleError} />
      <ErrorDetailsBody error={sampleError} />
    </Demo>
  );
}

function RouteErrorSpecimen() {
  return (
    <div className="overflow-hidden rounded-sheet border border-border [&>div]:min-h-0">
      <RouteErrorComponent
        error={new Error("The requested recipe was not found")}
        reset={() => {}}
        info={{ componentStack: "" }}
      />
    </div>
  );
}

function RouteNotFoundSpecimen() {
  return (
    <div className="overflow-hidden rounded-sheet border border-border [&>div]:min-h-0">
      <RouteNotFound />
    </div>
  );
}

function QueryRefreshStatusSpecimen() {
  return (
    <Demo label="Failed refresh beside retained content" stack>
      <QueryRefreshStatus
        error={sampleError}
        onRetry={() => {}}
        retained="pane"
      />
      <QueryRefreshStatus error={sampleError} onRetry={() => {}} />
    </Demo>
  );
}

function BackgroundRefreshDemo() {
  const { refetch } = useQuery({
    queryKey: ["operation", "dashboard.counts", {}],
    queryFn: () =>
      new Promise<number>((resolve) => {
        window.setTimeout(() => resolve(4), 1500);
      }),
    initialData: 4,
    staleTime: Infinity,
  });

  return (
    <Demo label="Refresh the sample sidebar count">
      <Button variant="outline" size="sm" onClick={() => void refetch()}>
        Refresh
      </Button>
      <BackgroundRefreshStatus />
    </Demo>
  );
}

function BackgroundRefreshStatusSpecimen() {
  const [client] = useState(() => new QueryClient());
  return (
    <QueryClientProvider client={client}>
      <BackgroundRefreshDemo />
    </QueryClientProvider>
  );
}

const pending = new Promise<never>(() => {});

function NeverResolves() {
  use(pending);
  return null;
}

function QuerySectionSpecimen() {
  // A permanently suspended child would keep the server response open.
  const hydrated = useHydrated();
  return (
    <QuerySection
      title="spend"
      fallback={<LoadingLine label="Loading spend…" />}
    >
      {hydrated ? <NeverResolves /> : <LoadingLine label="Loading spend…" />}
    </QuerySection>
  );
}

const CATALOG_TOASTER = "ui-catalog";

function ToasterSpecimen() {
  const f = useFixture();
  const pane = usePane();
  const toasterId = `${CATALOG_TOASTER}-${pane ?? "single"}`;
  return (
    <Demo label="Raise a toast">
      <Button
        variant="outline"
        onClick={() => toast.success(`Saved ${f.productShort}`, { toasterId })}
      >
        Success
      </Button>
      <Button
        variant="outline"
        onClick={() =>
          toast.error("Couldn't sync the pantry", {
            toasterId,
            description: f.sentence,
          })
        }
      >
        Error
      </Button>
      <Button
        variant="outline"
        onClick={() => toast.loading("Importing receipts…", { toasterId })}
      >
        Loading
      </Button>
      <Toaster
        id={toasterId}
        position={pane === "dark" ? "bottom-right" : "bottom-left"}
      />
    </Demo>
  );
}

function TooltipSpecimen() {
  return (
    <OverlayDemo
      preview={
        <span className="inline-flex w-fit rounded-control bg-foreground px-2 py-1 text-xs text-background">
          Copy shortcode
        </span>
      }
      trigger={
        <>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button size="icon" variant="outline" aria-label="Copy" />
              }
            >
              <CopyIcon />
            </TooltipTrigger>
            <TooltipContent>Copy shortcode</TooltipContent>
          </Tooltip>
          <LazyTooltip content="Deferred tooltip content">
            <Button variant="outline">Lazy</Button>
          </LazyTooltip>
        </>
      }
    />
  );
}

function PopoverSpecimen() {
  const f = useFixture();
  return (
    <OverlayDemo
      preview={
        <StaticOverlay title="Shelf B" description={f.locationPath}>
          <p className="text-muted-foreground">{f.count} items stored here.</p>
        </StaticOverlay>
      }
      trigger={
        <>
          <Popover>
            <PopoverTrigger render={<Button variant="outline" />}>
              Open popover
            </PopoverTrigger>
            <PopoverContent>
              <PopoverHeader>
                <PopoverTitle>Shelf B</PopoverTitle>
                <Description size="xs">{f.locationPath}</Description>
              </PopoverHeader>
            </PopoverContent>
          </Popover>
          <LazyPopover
            trigger={<Button variant="outline">Lazy popover</Button>}
            content={() => <p className="text-sm">Loaded on open.</p>}
          />
        </>
      }
    />
  );
}

function HoverCardSpecimen() {
  const f = useFixture();
  return (
    <OverlayDemo
      preview={
        <StaticOverlay className="max-w-80 gap-1 p-3 text-xs">
          <p className="font-medium">{f.vendorName}</p>
          <p className="text-muted-foreground">12 orders, last in October</p>
        </StaticOverlay>
      }
      trigger={
        <HoverCard>
          <PreviewCard.Trigger
            href="#ui-specimen-hover-card"
            className="text-sm text-link underline"
          >
            Hover vendor
          </PreviewCard.Trigger>
          <HoverCardContent>
            <p className="font-medium">{f.vendorName}</p>
            <p className="text-sm text-muted-foreground">
              12 orders, last in October
            </p>
          </HoverCardContent>
        </HoverCard>
      }
    />
  );
}

function DropdownMenuSpecimen() {
  const [sort, setSort] = useState("name");
  return (
    <OverlayDemo
      preview={
        <StaticOverlay surface="menu">
          <p className="px-2 py-1 text-2xs font-medium text-muted-foreground">
            Product
          </p>
          <StaticMenuItem active>
            <PencilSimpleIcon /> Rename
            <Kbd className="ml-auto">R</Kbd>
          </StaticMenuItem>
          <StaticMenuItem>
            <CopyIcon /> Duplicate
          </StaticMenuItem>
          <Separator className="-mx-1 my-1 w-auto" />
          <StaticMenuItem destructive>
            <TrashIcon /> Delete
          </StaticMenuItem>
        </StaticOverlay>
      }
      trigger={
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="outline" />}>
            Open menu
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuGroup>
              <DropdownMenuLabel>Product</DropdownMenuLabel>
              <DropdownMenuItem>
                <PencilSimpleIcon /> Rename
                <DropdownMenuShortcut>R</DropdownMenuShortcut>
              </DropdownMenuItem>
              <DropdownMenuItem>
                <CopyIcon /> Duplicate
              </DropdownMenuItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuSubmenu>
              <DropdownMenuSubmenuTrigger>Sort by</DropdownMenuSubmenuTrigger>
              <DropdownMenuSubmenuContent>
                <DropdownMenuRadioGroup value={sort} onValueChange={setSort}>
                  <DropdownMenuRadioItem value="name">
                    Name
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="updated">
                    Updated
                  </DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuSubmenuContent>
            </DropdownMenuSubmenu>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive">
              <TrashIcon /> Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      }
    />
  );
}

function DialogSpecimen() {
  const f = useFixture();
  const [open, setOpen] = useState(false);
  return (
    <OverlayDemo
      preview={
        <StaticOverlay
          title="Rename product"
          description="The new name shows everywhere it's linked."
          footer={
            <>
              <Button variant="outline" tabIndex={-1}>
                Cancel
              </Button>
              <Button tabIndex={-1}>Rename</Button>
            </>
          }
        >
          <Input aria-hidden tabIndex={-1} defaultValue={f.productShort} />
        </StaticOverlay>
      }
      trigger={
        <>
          <Button variant="outline" onClick={() => setOpen(true)}>
            Open dialog
          </Button>
          <Overlay
            open={open}
            onOpenChange={setOpen}
            title="Rename product"
            description="The new name shows everywhere it's linked."
            primary={{ label: "Rename", onClick: () => setOpen(false) }}
          >
            <Input aria-label="Name" defaultValue={f.productShort} />
          </Overlay>
        </>
      }
    />
  );
}

function AlertDialogSpecimen() {
  const [open, setOpen] = useState(false);
  return (
    <OverlayDemo
      preview={
        <StaticOverlay
          className="max-w-sm"
          title="Delete this shelf?"
          description="Its 12 items move to the parent location."
          footer={
            <>
              <Button variant="outline" tabIndex={-1}>
                Cancel
              </Button>
              <Button variant="destructive" tabIndex={-1}>
                Delete
              </Button>
            </>
          }
        />
      }
      trigger={
        <>
          <Button variant="outline" onClick={() => setOpen(true)}>
            Open alert dialog
          </Button>
          <AlertDialog open={open} onOpenChange={setOpen}>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Delete this shelf?</AlertDialogTitle>
                <AlertDialogDescription>
                  Its 12 items move to the parent location.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  onClick={() => setOpen(false)}
                >
                  Delete
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </>
      }
    />
  );
}

function SheetSpecimen() {
  const f = useFixture();
  const [open, setOpen] = useState(false);
  return (
    <OverlayDemo
      preview={
        <StaticOverlay
          title="Filters"
          description="Narrow the pantry list."
          className="max-w-72"
        >
          <p className="text-muted-foreground">Location: {f.locationPath}</p>
        </StaticOverlay>
      }
      trigger={
        <>
          <Button variant="outline" onClick={() => setOpen(true)}>
            Open sheet
          </Button>
          <Overlay
            open={open}
            onOpenChange={setOpen}
            title="Filters"
            description="Narrow the pantry list."
            placement="panel"
            primary={{ label: "Apply", onClick: () => setOpen(false) }}
          >
            <p className="text-sm break-words">Location: {f.locationPath}</p>
          </Overlay>
        </>
      }
    />
  );
}

function CommandItems() {
  return (
    <>
      <CommandGroup heading="Go to">
        <CommandItem>
          Pantry <Kbd className="ml-auto">G P</Kbd>
        </CommandItem>
        <CommandItem>Recipes</CommandItem>
      </CommandGroup>
      <CommandSeparator />
      <CommandGroup heading="Create">
        <CommandItem>New task</CommandItem>
      </CommandGroup>
    </>
  );
}

function CommandSpecimen() {
  const [open, setOpen] = useState(false);
  return (
    <OverlayDemo
      preview={
        <StaticOverlay surface="menu" title="Command Palette">
          <StaticMenuItem active>
            Pantry <Kbd className="ml-auto">G P</Kbd>
          </StaticMenuItem>
          <StaticMenuItem>Recipes</StaticMenuItem>
          <Separator />
          <StaticMenuItem>New task</StaticMenuItem>
        </StaticOverlay>
      }
      trigger={
        <>
          <Button variant="outline" onClick={() => setOpen(true)}>
            Open command dialog
          </Button>
          <CommandDialog open={open} onOpenChange={setOpen}>
            <CommandInput placeholder="Search or type a command…" />
            <CommandList>
              <CommandItems />
            </CommandList>
          </CommandDialog>
        </>
      }
    />
  );
}

function ErrorDetailsDialogSpecimen() {
  return (
    <OverlayDemo
      preview={
        <StaticOverlay title="Technical details">
          <p className="break-words">{sampleError.message}</p>
        </StaticOverlay>
      }
      trigger={
        <Button
          variant="outline"
          onClick={() => openErrorDetailsDialog(sampleError)}
        >
          Open technical details
        </Button>
      }
    />
  );
}

export const primitiveSpecimens: SpecimenRenderers<"primitives"> = {
  button: ButtonSpecimen,
  badge: BadgeSpecimen,
  pill: PillSpecimen,
  "enum-pill": EnumPillSpecimen,
  "action-chip": ActionChipSpecimen,
  alert: AlertSpecimen,
  avatar: AvatarSpecimen,
  breadcrumb: BreadcrumbSpecimen,
  tabs: TabsSpecimen,
  toggle: ToggleSpecimen,
  "toggle-group": ToggleGroupSpecimen,
  switch: SwitchSpecimen,
  checkbox: CheckboxSpecimen,
  label: LabelSpecimen,
  input: InputSpecimen,
  "input-group": InputGroupSpecimen,
  textarea: TextareaSpecimen,
  field: FieldSpecimen,
  kbd: KbdSpecimen,
  "key-hint": KeyHintSpecimen,
  eyebrow: EyebrowSpecimen,
  description: DescriptionSpecimen,
  "status-text": StatusTextSpecimen,
  "none-value": NoneValueSpecimen,
  "highlight-match": HighlightMatchSpecimen,
  "inline-text-diff": InlineTextDiffSpecimen,
  "external-link": ExternalLinkSpecimen,
  separator: SeparatorSpecimen,
  table: TableSpecimen,
  "code-block": CodeBlockSpecimen,
  "json-renderer": JsonRendererSpecimen,
  trace: TraceSpecimen,
  "format-amount": FormatAmountSpecimen,
  "cloudflare-icon": CloudflareIconSpecimen,
  spinner: SpinnerSpecimen,
  skeleton: SkeletonSpecimen,
  "loading-line": LoadingLineSpecimen,
  "loading-skeletons": LoadingSkeletonsSpecimen,
  "progress-meter": ProgressMeterSpecimen,
  "progress-step-strip": ProgressStepStripSpecimen,
  "empty-state": EmptyStateSpecimen,
  "error-display": ErrorDisplaySpecimen,
  "load-failure": LoadFailureSpecimen,
  "error-details": ErrorDetailsSpecimen,
  "route-error": RouteErrorSpecimen,
  "route-not-found": RouteNotFoundSpecimen,
  "query-refresh-status": QueryRefreshStatusSpecimen,
  "background-refresh-status": BackgroundRefreshStatusSpecimen,
  "query-section": QuerySectionSpecimen,
  toaster: ToasterSpecimen,
  tooltip: TooltipSpecimen,
  popover: PopoverSpecimen,
  "hover-card": HoverCardSpecimen,
  "dropdown-menu": DropdownMenuSpecimen,
  dialog: DialogSpecimen,
  "alert-dialog": AlertDialogSpecimen,
  sheet: SheetSpecimen,
  command: CommandSpecimen,
  "error-details-dialog": ErrorDetailsDialogSpecimen,
};
