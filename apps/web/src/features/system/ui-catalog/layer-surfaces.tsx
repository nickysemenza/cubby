import { FunnelIcon } from "@phosphor-icons/react/dist/csr/Funnel";
import { GaugeIcon } from "@phosphor-icons/react/dist/csr/Gauge";
import { PackageIcon } from "@phosphor-icons/react/dist/csr/Package";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import { SwatchesIcon } from "@phosphor-icons/react/dist/csr/Swatches";
import { TreeStructureIcon } from "@phosphor-icons/react/dist/csr/TreeStructure";
import { useState } from "react";

import { Page } from "~/entity/page/page";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
} from "~/ui/primitives/dropdown-menu";
import { Input } from "~/ui/primitives/input";
import { Kbd } from "~/ui/primitives/kbd";
import { BulkActionDialog } from "~/ui/surfaces/bulk-action-dialog";
import { ConfirmDialog } from "~/ui/surfaces/confirm-dialog";
import { Disclosure } from "~/ui/surfaces/disclosure";
import {
  FloatingInspectorLayout,
  InspectorStack,
  useInspectorLevel,
} from "~/ui/surfaces/floating-inspector";
import { Grid } from "~/ui/surfaces/grid";
import { LazyMoreMenu, MoreMenuTrigger } from "~/ui/surfaces/more-menu-trigger";
import { NestedSheet } from "~/ui/surfaces/nested-sheet";
import { Overlay } from "~/ui/surfaces/overlay";
import { PageHeader } from "~/ui/surfaces/page-header";
import { Panel } from "~/ui/surfaces/panel";
import { PeekPopover } from "~/ui/surfaces/peek-popover";
import { PrevNextButtons } from "~/ui/surfaces/prev-next-buttons";
import { RouteTabs } from "~/ui/surfaces/route-tabs";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import {
  SidePanel,
  SidePanelIconTile,
  SidePanelSection,
} from "~/ui/surfaces/side-panel";
import { Stack } from "~/ui/surfaces/stack";
import {
  DomainDot,
  MonogramTile,
  SunroomSheet,
  type SunroomDomainTone,
  Well,
} from "~/ui/surfaces/sunroom";
import { Toolbar } from "~/ui/surfaces/toolbar";
import { AccountPlaceholder } from "~/ui/surfaces/user-avatar-dropdown";
import { UserAvatarMenu } from "~/ui/surfaces/user-avatar-dropdown-content";

import { useFixture } from "./sandbox-context";
import {
  Demo,
  OverlayDemo,
  type SpecimenRenderers,
  StaticOverlay,
} from "./specimen-kit";

const DOMAINS: readonly SunroomDomainTone[] = [
  "plan",
  "cook",
  "pantry",
  "garden",
  "house",
  "purchases",
  "finance",
];

function SunroomSpecimen() {
  const f = useFixture();
  return (
    <div className="space-y-4">
      <Demo label="SunroomSheet holding a Well" stack>
        <SunroomSheet className="p-4">
          <p className="text-sm font-medium break-words">{f.productName}</p>
          <Well className="mt-3 p-3 text-xs break-words text-muted-foreground">
            {f.locationPath}
          </Well>
        </SunroomSheet>
      </Demo>
      <Demo label="DomainDot and MonogramTile">
        {DOMAINS.map((domain) => (
          <span key={domain} className="inline-flex items-center gap-1.5">
            <DomainDot domain={domain} />
            <MonogramTile label={domain} domain={domain} />
          </span>
        ))}
        <MonogramTile label={f.productName} size="xs" domain="pantry" />
        <MonogramTile label={f.productName} size="md" domain="pantry" />
      </Demo>
    </div>
  );
}

function PanelSpecimen() {
  const f = useFixture();
  return (
    <Grid cols="pair">
      {(["default", "muted", "warning", "record"] as const).map((tone) => (
        <Panel
          key={tone}
          tone={tone}
          title={`tone="${tone}"`}
          headingAs="h4"
          caption={f.sentence}
          actions={
            <Button size="xs" variant="ghost">
              Clear
            </Button>
          }
        >
          <p className="text-sm">{f.productName}</p>
        </Panel>
      ))}
    </Grid>
  );
}

function SectionSpecimen() {
  const f = useFixture();
  return (
    <Stack gap="lg">
      <Section
        title="Recipes"
        headingAs="h3"
        count={f.count}
        caption="Where this product is used."
        actions={
          <Button size="icon-xs" variant="ghost" aria-label="Add recipe">
            <PlusIcon />
          </Button>
        }
      >
        <p className="text-sm">{f.sentence}</p>
      </Section>
      <Section title="Compact" headingAs="h4" compact ruled>
        <p className="text-sm">A nested, ruled section.</p>
      </Section>
      <Section title="Purchases" headingAs="h3" count={0} empty>
        <p className="text-sm text-muted-foreground">No purchases yet.</p>
      </Section>
      <Section
        title="Folding"
        headingAs="h3"
        disclosure={{ defaultOpen: false }}
      >
        <p className="text-sm">Hidden until opened.</p>
      </Section>
    </Stack>
  );
}

function DisclosureSpecimen() {
  const f = useFixture();
  return (
    <Stack gap="sm">
      <Disclosure
        summary="Storage history"
        meta={<span className="font-mono text-xs">{f.count}</span>}
        defaultOpen
      >
        <p className="text-sm">{f.locationPath}</p>
      </Disclosure>
      <Disclosure summary="Raw diagnostics" trace>
        <p className="font-mono text-xs">{f.barcode}</p>
      </Disclosure>
    </Stack>
  );
}

function Block({ children }: { children: string }) {
  return (
    <span className="rounded-well border border-border bg-well px-3 py-1.5 text-xs">
      {children}
    </span>
  );
}

function StackSpecimen() {
  return (
    <Row gap="lg" wrap align="start">
      {(["xs", "sm", "md", "lg"] as const).map((gap) => (
        <Stack key={gap} gap={gap}>
          <p className="font-mono text-2xs text-muted-foreground">
            gap=&quot;{gap}&quot;
          </p>
          <Block>One</Block>
          <Block>Two</Block>
        </Stack>
      ))}
    </Row>
  );
}

function RowSpecimen() {
  return (
    <Stack gap="sm">
      {(["start", "between", "end"] as const).map((justify) => (
        <Row
          key={justify}
          justify={justify}
          gap="sm"
          className="rounded-well border border-dashed border-border p-2"
        >
          <Block>{justify}</Block>
          <Block>Two</Block>
        </Row>
      ))}
    </Stack>
  );
}

function GridSpecimen() {
  return (
    <Grid cols="cards3" gap="sm">
      {["One", "Two", "Three", "Four", "Five", "Six"].map((label) => (
        <Block key={label}>{label}</Block>
      ))}
    </Grid>
  );
}

function ToolbarSpecimen() {
  const f = useFixture();
  return (
    <Toolbar
      label="Pantry filters"
      start={
        <>
          <Button size="sm" variant="outline">
            <FunnelIcon /> Filter
          </Button>
          <Button size="sm" variant="ghost">
            Sort
          </Button>
        </>
      }
      end={
        <Button size="sm">
          <PlusIcon /> Add
        </Button>
      }
      below={
        <Row gap="xs" wrap>
          {f.tags.slice(0, 6).map((tag) => (
            <Badge key={tag} variant="outline" size="sm">
              {tag}
            </Badge>
          ))}
        </Row>
      }
    />
  );
}

function PageHeaderSpecimen() {
  const f = useFixture();
  return (
    <Stack gap="lg">
      <PageHeader
        layout="stacked"
        breadcrumb={<span>Pantry / Products</span>}
        media={<MonogramTile label={f.productName} domain="pantry" size="md" />}
        title={f.productName}
        status={<Badge variant="warning">Running low</Badge>}
        facts={[
          <span key="qty">
            <strong>{f.count}</strong> on hand
          </span>,
          <span key="last">
            Last purchase <strong>Oct 12</strong>
          </span>,
        ]}
        actions={
          <>
            <Button variant="outline">Edit</Button>
            <Button>Restock</Button>
          </>
        }
      />
      <PageHeader
        layout="inline"
        title="Products"
        facts={[
          <span key="count">
            <strong>{f.bigCount}</strong> products
          </span>,
        ]}
        tools={<Input aria-label="Search products" placeholder="Search…" />}
        actions={<Button>New product</Button>}
      />
    </Stack>
  );
}

function PageWrapperSpecimen() {
  return (
    <div className="overflow-hidden rounded-well border border-dashed border-border">
      <Page variant="bare">
        <p className="py-4 text-sm text-muted-foreground">
          The contained page column, its gutters and max width.
        </p>
      </Page>
    </div>
  );
}

function RouteTabsSpecimen() {
  return (
    <div
      onClickCapture={(event) => {
        if (event.target instanceof Element && event.target.closest("a")) {
          event.preventDefault();
        }
      }}
    >
      <RouteTabs
        label="System pages"
        current="/system/ui"
        pending={false}
        tabs={[
          { to: "/system", label: "Overview", icon: GaugeIcon },
          { to: "/system/schema", label: "Schema", icon: TreeStructureIcon },
          {
            to: "/system/ui",
            label: "UI",
            icon: SwatchesIcon,
            adornment: <Badge size="xs">New</Badge>,
          },
        ]}
      />
    </div>
  );
}

function PrevNextButtonsSpecimen() {
  const [index, setIndex] = useState(3);
  return (
    <Stack gap="sm">
      <PrevNextButtons
        previous={{
          label: "Previous",
          onClick: () => setIndex((value) => value - 1),
          disabled: index <= 1,
          shortcut: "K",
        }}
        next={{
          label: "Next",
          onClick: () => setIndex((value) => value + 1),
          disabled: index >= 9,
          shortcut: "J",
        }}
      >
        <span className="font-mono text-xs tabular-nums">{index} of 9</span>
      </PrevNextButtons>
      <PrevNextButtons
        compact
        previous={{ label: "Previous", onClick: () => {} }}
        next={{ label: "Next", onClick: () => {}, disabled: true }}
      />
    </Stack>
  );
}

function MoreMenuSpecimen() {
  return (
    <Demo label="Trigger and lazy menu">
      <DropdownMenu>
        <MoreMenuTrigger />
        <DropdownMenuContent align="end">
          <DropdownMenuItem>Rename</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <LazyMoreMenu
        items={() => (
          <>
            <DropdownMenuItem>Rename</DropdownMenuItem>
            <DropdownMenuItem>Duplicate</DropdownMenuItem>
            <DropdownMenuItem variant="destructive">Delete</DropdownMenuItem>
          </>
        )}
      />
    </Demo>
  );
}

function UserAvatarDropdownSpecimen() {
  const f = useFixture();
  const [action, setAction] = useState<string | null>(null);
  return (
    <Demo label="Synthetic account menu and loading placeholder">
      <UserAvatarMenu
        user={{ name: f.personName, email: f.email }}
        onSettings={() => setAction("Settings (preview)")}
        onSignOut={() => setAction("Sign out (preview — session untouched)")}
      />
      <AccountPlaceholder />
      {action ? (
        <span className="font-mono text-2xs text-muted-foreground">
          {action}
        </span>
      ) : null}
    </Demo>
  );
}

function OverlaySpecimen() {
  const f = useFixture();
  const [open, setOpen] = useState(false);
  const [panel, setPanel] = useState(false);
  return (
    <OverlayDemo
      preview={
        <StaticOverlay
          title="Move to shelf"
          description={f.locationPath}
          footer={
            <>
              <Button variant="outline" tabIndex={-1}>
                Cancel
              </Button>
              <Button tabIndex={-1}>Move</Button>
            </>
          }
        />
      }
      trigger={
        <>
          <Button variant="outline" onClick={() => setOpen(true)}>
            Open overlay
          </Button>
          <Button variant="outline" onClick={() => setPanel(true)}>
            Open panel placement
          </Button>
          <Overlay
            open={open}
            onOpenChange={setOpen}
            title="Move to shelf"
            description={f.locationPath}
            primary={{ label: "Move", onClick: () => setOpen(false) }}
          >
            <p className="text-sm">{f.sentence}</p>
          </Overlay>
          <Overlay
            open={panel}
            onOpenChange={setPanel}
            placement="panel"
            title="Workspace panel"
            footer={<p className="text-xs text-muted-foreground">Read-only</p>}
          >
            <p className="text-sm">{f.sentence}</p>
          </Overlay>
        </>
      }
    />
  );
}

function ConfirmDialogSpecimen() {
  const [open, setOpen] = useState(false);
  return (
    <OverlayDemo
      preview={
        <StaticOverlay
          title="Discard this draft?"
          description="Your changes to the recipe will be lost."
          footer={
            <>
              <Button variant="outline" tabIndex={-1}>
                Keep editing
              </Button>
              <Button variant="destructive" tabIndex={-1}>
                Discard
              </Button>
            </>
          }
        />
      }
      trigger={
        <>
          <Button variant="outline" onClick={() => setOpen(true)}>
            Open confirm dialog
          </Button>
          <ConfirmDialog
            open={open}
            onOpenChange={setOpen}
            title="Discard this draft?"
            description="Your changes to the recipe will be lost."
            action="Discard"
            cancel="Keep editing"
            irreversible
            onConfirm={() => setOpen(false)}
          />
        </>
      }
    />
  );
}

function BulkActionDialogSpecimen() {
  const f = useFixture();
  const [open, setOpen] = useState(false);
  const items = [
    { id: "a", name: f.productName },
    { id: "b", name: "Basmati rice" },
    { id: "c", name: "Sea salt flakes" },
  ];
  return (
    <OverlayDemo
      preview={
        <StaticOverlay
          title="Archive 3 Products?"
          description="Archived products leave lists but keep their history."
          footer={
            <>
              <Button variant="outline" tabIndex={-1}>
                Cancel
              </Button>
              <Button tabIndex={-1}>Archive 3</Button>
            </>
          }
        >
          <ul className="grid gap-1 text-sm">
            {items.map((item) => (
              <li key={item.id} className="truncate">
                {item.name}
              </li>
            ))}
          </ul>
        </StaticOverlay>
      }
      trigger={
        <>
          <Button variant="outline" onClick={() => setOpen(true)}>
            Open bulk action dialog
          </Button>
          <BulkActionDialog
            open={open}
            onOpenChange={setOpen}
            items={items}
            action="Archive"
            outcome="change"
            itemNoun="Product"
            description="Archived products leave lists but keep their history."
            renderItem={(item) => item.name}
            effect={() => ({ from: "Active", to: "Archived" })}
            onSubmit={async () => setOpen(false)}
            isPending={false}
          />
        </>
      }
    />
  );
}

function PeekPopoverSpecimen() {
  const f = useFixture();
  const [open, setOpen] = useState(false);
  return (
    <OverlayDemo
      preview={
        <StaticOverlay surface="tray" className="max-w-95 p-3.5">
          <div className="flex items-center gap-2.5">
            <MonogramTile label={f.productName} domain="pantry" />
            <div className="min-w-0">
              <p className="truncate font-bold">{f.productName}</p>
              <p className="font-mono text-2xs text-muted-foreground">
                Pantry · {f.locationPath}
              </p>
            </div>
          </div>
          <p className="text-muted-foreground">{f.sentence}</p>
          <Button variant="outline" size="sm" tabIndex={-1}>
            Expand sheet <Kbd>↵</Kbd>
          </Button>
        </StaticOverlay>
      }
      trigger={
        <>
          <Button variant="outline" onClick={() => setOpen(true)}>
            Open peek
          </Button>
          {open ? (
            <PeekPopover
              label="Product peek"
              leading={<MonogramTile label={f.productName} domain="pantry" />}
              title={f.productName}
              subtitle={<span>{f.locationPath}</span>}
              onClose={() => setOpen(false)}
              onExpand={() => setOpen(false)}
              onPrev={() => {}}
              onNext={() => {}}
            >
              <p>{f.sentence}</p>
            </PeekPopover>
          ) : null}
        </>
      }
    />
  );
}

function NestedSheetSpecimen() {
  const f = useFixture();
  const [open, setOpen] = useState(false);
  return (
    <OverlayDemo
      preview={
        <StaticOverlay
          title={f.productName}
          description={`${f.vendorName}, bought Nov 2`}
          className="max-w-md"
        >
          <p className="text-muted-foreground">Stored in {f.locationPath}</p>
          <p>{f.sentence}</p>
        </StaticOverlay>
      }
      trigger={
        <>
          <Button variant="outline" onClick={() => setOpen(true)}>
            Open nested sheet
          </Button>
          <NestedSheet
            open={open}
            title={f.productName}
            onClose={() => setOpen(false)}
            onPrev={() => {}}
            onNext={() => {}}
            onOpenFull={() => setOpen(false)}
          >
            <Stack gap="md" className="p-4">
              <p className="text-sm text-muted-foreground">
                {f.vendorName}, bought Nov 2
              </p>
              <p className="text-sm break-words">Stored in {f.locationPath}</p>
              <p className="text-sm break-words">{f.sentence}</p>
            </Stack>
          </NestedSheet>
        </>
      }
    />
  );
}

function SidePanelBody() {
  const f = useFixture();
  return (
    <>
      <SidePanelSection title="Overview">
        <p className="text-sm">{f.sentence}</p>
      </SidePanelSection>
      <SidePanelSection title="Storage">
        <p className="text-sm">{f.locationPath}</p>
      </SidePanelSection>
      <SidePanelSection title="Spend">
        <CurrencyValue value={f.amount} />
      </SidePanelSection>
    </>
  );
}

function ProductInspector({ onClose }: { onClose?: () => void }) {
  const f = useFixture();
  return (
    <SidePanel
      label="Product inspector"
      icon={
        <SidePanelIconTile>
          <PackageIcon />
        </SidePanelIconTile>
      }
      eyebrow="Pantry · Product"
      title={f.productName}
      onClose={onClose}
    >
      <SidePanelBody />
    </SidePanel>
  );
}

function SidePanelSpecimen() {
  return (
    <div className="h-64 max-w-md overflow-hidden rounded-sheet border border-border">
      <InspectorStack
        root={<ProductInspector />}
        rootCrumb="Product"
        floating={false}
        keysEnabled={false}
      />
    </div>
  );
}

function FloatingInspectorSpecimen() {
  const f = useFixture();
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return (
    <OverlayDemo
      preview={<SidePanelSpecimen />}
      trigger={
        <FloatingInspectorLayout
          panel={open ? <ProductInspector onClose={close} /> : null}
          title={f.productName}
          onClose={close}
        >
          <Button variant="outline" onClick={() => setOpen(true)}>
            Open floating inspector
          </Button>
        </FloatingInspectorLayout>
      }
    />
  );
}

function DrillLevel({ shelf = false }: { shelf?: boolean }) {
  const f = useFixture();
  const inspector = useInspectorLevel();
  return (
    <SidePanel
      label={shelf ? "Shelf inspector" : "Pantry inspector"}
      title={shelf ? f.locationPath : "Pantry"}
    >
      <SidePanelSection title={shelf ? "Products" : "Locations"}>
        <Button
          variant="outline"
          size="sm"
          onClick={() =>
            inspector?.drill.push(
              shelf
                ? {
                    key: "product",
                    title: f.productName,
                    content: <ProductInspector />,
                  }
                : {
                    key: "shelf",
                    title: f.locationPath,
                    content: <DrillLevel shelf />,
                  },
            )
          }
        >
          {shelf ? f.productName : f.locationPath}
        </Button>
      </SidePanelSection>
    </SidePanel>
  );
}

function PanelDrillSpecimen() {
  return (
    <Demo
      label="Open a shelf, then a product. Use the breadcrumbs to go back."
      stack
    >
      <div className="h-64 max-w-md overflow-hidden rounded-sheet border border-border">
        <InspectorStack
          root={<DrillLevel />}
          rootCrumb="Pantry"
          floating={false}
          keysEnabled={false}
        />
      </div>
    </Demo>
  );
}

export const surfaceSpecimens: SpecimenRenderers<"surfaces"> = {
  sunroom: SunroomSpecimen,
  panel: PanelSpecimen,
  section: SectionSpecimen,
  disclosure: DisclosureSpecimen,
  stack: StackSpecimen,
  row: RowSpecimen,
  grid: GridSpecimen,
  toolbar: ToolbarSpecimen,
  "page-header": PageHeaderSpecimen,
  "page-wrapper": PageWrapperSpecimen,
  "route-tabs": RouteTabsSpecimen,
  "prev-next-buttons": PrevNextButtonsSpecimen,
  "more-menu-trigger": MoreMenuSpecimen,
  "user-avatar-dropdown": UserAvatarDropdownSpecimen,
  overlay: OverlaySpecimen,
  "confirm-dialog": ConfirmDialogSpecimen,
  "bulk-action-dialog": BulkActionDialogSpecimen,
  "peek-popover": PeekPopoverSpecimen,
  "nested-sheet": NestedSheetSpecimen,
  "side-panel": SidePanelSpecimen,
  "floating-inspector": FloatingInspectorSpecimen,
  "panel-drill": PanelDrillSpecimen,
};
