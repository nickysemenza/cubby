import { type LocationShortcode } from "@cubby/schemas/identifiers";
import type { ProductImagePurpose } from "@cubby/schemas/image-summary";
import type { PhotoGroupProposal } from "@cubby/schemas/photo-import-run";
import {
  functionalUpdate,
  type RowSelectionState,
} from "@tanstack/react-table";
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import { BulkEditDialogBody } from "~/entity/actions/bulk-edit-entity-action";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ListBulkActionBar } from "~/entity/hooks/use-list-bulk-actions";
import { createPhotoColumns } from "~/entity/table/photo-columns";
import RTable from "~/entity/table/table";
import {
  CellEditTrigger,
  renderCellEditDisplay,
  useCellEditTriggerPresentation,
} from "~/ui/data-ink/table/cell-edit-trigger";
import { TableDensityOverrideContext } from "~/ui/data-ink/table/density";
import { buildSelectColumn } from "~/ui/data-ink/table/row-selection";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import type { CubbyRow } from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { useBulkActions } from "~/ui/data-ink/table/use-bulk-actions";
import {
  useLocalGrouping,
  type LocalGroupOption,
} from "~/ui/data-ink/table/use-local-grouping";
import { useLocalTable } from "~/ui/data-ink/table/use-local-table";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Stack } from "~/ui/surfaces/stack";

import {
  brandChoice,
  classifyProposalAttention,
  isStaleGroup,
  proposalDisplayName,
  type ImagesById,
} from "./photo-review-model";
import {
  proposalApparelFields,
  representativePhoto,
} from "./photo-review-shelf";
import {
  canEditPhotoField,
  PartialPhotoSave,
  PHOTO_EDIT_LABELS,
  photoTablePatch,
  productPhotoEditor,
  receivePhotoEditor,
  type PhotoTableEdit,
  type PhotoTableEditor,
} from "./photo-review-table-edit";
import { photoTile } from "./photo-run-photos";

type SaveEdit = (
  rows: readonly PhotoGroupProposal[],
  edit: PhotoTableEdit,
) => Promise<void>;

type TableField = keyof typeof PHOTO_EDIT_LABELS;
type Editor = PhotoTableEditor & { rows: readonly PhotoGroupProposal[] };

const TableActions = createContext<{
  busy: boolean;
  edit: (editor: Editor) => void;
  canEdit: (proposal: PhotoGroupProposal, field: TableField) => boolean;
  onOpen: (groupKey: string) => void;
} | null>(null);

function PhotoTableCell({
  field,
  proposal,
  children,
}: {
  field: TableField;
  proposal: PhotoGroupProposal;
  children: ReactNode;
}) {
  const actions = useContext(TableActions);
  const presentation = useCellEditTriggerPresentation();
  if (!actions?.canEdit(proposal, field)) return children;
  const entity =
    field === "locationId" || field === "amount" ? "inventory" : "product";
  const label = `Edit ${PHOTO_EDIT_LABELS[field]} for ${proposalDisplayName(proposal)}`;
  const start = () => {
    if (!actions.busy)
      actions.edit({ rows: [proposal], entity, fields: [field] });
  };
  if (field === "locationId" || field === "brandId")
    return renderCellEditDisplay(
      {
        mode: "pencil-wrap",
        ref: null,
        onStartEdit: start,
        children,
        pencilLabel: label,
      },
      presentation,
    );
  return (
    <CellEditTrigger
      onStartEdit={start}
      aria-label={label}
      disabled={actions.busy}
    >
      {children}
    </CellEditTrigger>
  );
}

function NameCell({ row: { name, proposal, attention } }: { row: ReviewRow }) {
  const actions = useContext(TableActions);
  return (
    <Stack gap="xs" className="items-start">
      <Button
        id={`photo-item-${proposal.groupKey}`}
        type="button"
        variant="ghost"
        size="sm"
        className="h-auto max-w-full justify-start px-0 py-1 text-start leading-snug whitespace-normal"
        onClick={() => actions?.onOpen(proposal.groupKey)}
      >
        {name}
      </Button>
      {attention.badge ? (
        <Badge
          variant={
            attention.kind === "blocked"
              ? "warning"
              : attention.kind === "failed"
                ? "destructive"
                : "secondary"
          }
          size="sm"
          title={attention.issue ?? undefined}
        >
          {attention.badge}
        </Badge>
      ) : null}
    </Stack>
  );
}

const groupOrder = ["Needs attention", "Ready to approve", "Settled"];

type ReviewRow = {
  id: string;
  proposal: PhotoGroupProposal;
  name: string;
  attention: ReturnType<typeof classifyProposalAttention>;
};

const grouping: readonly LocalGroupOption<ReviewRow>[] = [
  {
    key: "review",
    icon: "list",
    label: "Review",
    order: groupOrder,
    value: (row) =>
      row.attention.kind === "settled"
        ? "Settled"
        : row.attention.kind === "ready"
          ? "Ready to approve"
          : "Needs attention",
  },
];

const getRowId = (row: ReviewRow) => row.id;
const canSelect = (row: ReviewRow) => row.proposal.state === "proposed";
const helper = createCubbyColumnHelper<ReviewRow>();
const PHOTO_PURPOSE_RANK: Record<ProductImagePurpose, number> = {
  item: 0,
  packaging: 1,
  label: 2,
};
const photosOf = (proposal: PhotoGroupProposal, images: ImagesById) =>
  [
    ...proposal.images
      .slice()
      .sort(
        (a, b) => PHOTO_PURPOSE_RANK[a.purpose] - PHOTO_PURPOSE_RANK[b.purpose],
      ),
    ...proposal.skip,
  ].flatMap((photo) => photoTile(images.get(photo.id)));
const photoDensity = { density: "photos" } as const;

function BrandName({ proposal }: { proposal: PhotoGroupProposal }) {
  const chosen = brandChoice(proposal);
  const id = chosen?.brandId;
  if (!id)
    return (
      chosen?.brandCreate?.name ??
      proposal.review?.observedIdentity?.brandCreate?.name ??
      "—"
    );
  const name = proposal.brandEvidence
    ?.flatMap((evidence) => evidence.matches)
    .find((match) => match.id === id)?.name;
  return <EntityRefLink entity="vendor" id={id} name={name} />;
}

function StockDestination({
  proposal,
  runLocationId,
}: {
  proposal: PhotoGroupProposal;
  runLocationId?: LocationShortcode | null;
}) {
  const stock = proposal.inventory;
  if (stock?.locationId && stock.locationName) {
    const path = stock.locationName.split(" › ");
    const name = path.pop();
    return (
      <span className="flex min-w-0 flex-col text-start">
        <EntityRefLink
          entity="location"
          id={stock.locationId}
          name={name}
          parent={path.join(" › ") || null}
        />
        {stock.mode === "move" || stock.locationId === runLocationId ? (
          <span className="text-xs text-muted-foreground">
            {stock.mode === "move" ? "Staged move" : "Run destination"}
          </span>
        ) : null}
      </span>
    );
  }
  if (stock) return "Location removed";
  const intent = proposal.review?.stockIntent;
  return intent === "receive" ? "Choose location" : "—";
}

export function PhotoReviewTable({
  proposals,
  imagesById,
  runStatus,
  runLocationId,
  ownerName,
  selected,
  busy,
  onSelect,
  onOpen,
  save,
}: {
  proposals: readonly PhotoGroupProposal[];
  imagesById: ImagesById;
  runStatus: string;
  runLocationId?: LocationShortcode | null;
  ownerName?: string | null;
  selected: ReadonlySet<string>;
  busy: boolean;
  onSelect: (keys: string[]) => void;
  onOpen: (key: string) => void;
  save: SaveEdit;
}) {
  const [editor, setEditor] = useState<Editor | null>(null);
  const canEdit = useCallback(
    (row: PhotoGroupProposal, field: TableField) =>
      !isStaleGroup(row, imagesById, runStatus) &&
      canEditPhotoField(row, field),
    [imagesById, runStatus],
  );
  const cellActions = useMemo(
    () => ({ busy, edit: setEditor, canEdit, onOpen }),
    [busy, canEdit, onOpen],
  );
  const rows = useMemo(
    () =>
      proposals.map((proposal) => ({
        id: proposal.groupKey,
        proposal,
        name: proposalDisplayName(proposal),
        attention: classifyProposalAttention(proposal, imagesById, runStatus),
      })),
    [proposals, imagesById, runStatus],
  );
  const columns = useMemo(
    () =>
      createCubbyColumnCollection<ReviewRow>((add) => {
        add(buildSelectColumn<ReviewRow>());
        for (const column of createPhotoColumns(helper, ({ proposal }) => ({
          photos: photosOf(proposal, imagesById),
          primaryId: representativePhoto(proposal, imagesById)?.id,
        })))
          add(column);
        add(
          helper.accessor((row) => row.name, {
            id: "name",
            header: "Name",
            size: 228,
            cell: ({ row }) => <NameCell row={row.original} />,
          }),
        );

        const editable = (
          proposal: PhotoGroupProposal,
          field: TableField,
          value: string,
          children?: ReactNode,
        ) => (
          <PhotoTableCell field={field} proposal={proposal}>
            {children ?? (value || "—")}
          </PhotoTableCell>
        );
        const addApparel = (field: "size" | "color", size: number) =>
          add(
            helper.accessor(
              ({ proposal }) => proposalApparelFields(proposal)[field] ?? "",
              {
                id: field,
                header: PHOTO_EDIT_LABELS[field],
                size,
                cell: ({ getValue, row }) => {
                  const proposal = row.original.proposal;
                  const value = getValue();
                  const system =
                    field === "size"
                      ? proposalApparelFields(proposal).sizeSystem
                      : null;
                  return editable(
                    proposal,
                    field,
                    value,
                    system &&
                      value &&
                      !value.toLowerCase().includes(system.toLowerCase())
                      ? `${system} ${value}`
                      : undefined,
                  );
                },
              },
            ),
          );
        addApparel("size", 77);
        add(
          helper.display({
            id: "brand",
            header: "Brand",
            size: 156,
            meta: attachCubbyColumnMeta<ReviewRow>({
              entityRefs: ({ proposal }) => {
                const brandId = brandChoice(proposal)?.brandId;
                return brandId
                  ? [{ entityKind: "vendor", entityId: brandId }]
                  : [];
              },
            }),
            cell: ({
              row: {
                original: { proposal },
              },
            }) =>
              editable(
                proposal,
                "brandId",
                "",
                <BrandName proposal={proposal} />,
              ),
          }),
        );
        add(
          helper.accessor(
            ({ proposal }) => proposal.inventory?.locationName ?? "",
            {
              id: "location",
              header: "Receive into",
              size: 216,
              meta: attachCubbyColumnMeta<ReviewRow>({
                entityRefs: ({ proposal }) => {
                  const locationId = proposal.inventory?.locationId;
                  return locationId
                    ? [{ entityKind: "location", entityId: locationId }]
                    : [];
                },
              }),
              cell: ({
                row: {
                  original: { proposal },
                },
              }) =>
                editable(
                  proposal,
                  "locationId",
                  "",
                  <StockDestination
                    proposal={proposal}
                    runLocationId={runLocationId}
                  />,
                ),
            },
          ),
        );
        addApparel("color", 113);
        add(
          helper.accessor(({ proposal }) => proposal.inventory?.quantity, {
            id: "quantity",
            header: "Qty",
            size: 63,
            cell: ({ getValue, row }) =>
              editable(
                row.original.proposal,
                "amount",
                getValue()?.toString() ?? "",
              ),
          }),
        );
        add(
          helper.display({
            id: "owner",
            header: "Owner",
            size: 148,
            cell: ({
              row: {
                original: { proposal },
              },
            }) => {
              const stock = proposal.inventory;
              if (!stock) return "—";
              if (stock.ownerPartyId)
                return (
                  <EntityRefLink entity="ledgerParty" id={stock.ownerPartyId} />
                );
              if (stock.ownershipMode === "explicit") return "Household";
              if (stock.ownershipMode === "inherit" || stock.existingEntryId)
                return "Existing owner";
              return ownerName ?? "Run member";
            },
          }),
        );
        for (const [key, label, size] of [
          ["model", "Model", 155],
          ["sizeSystem", "Size system", 115],
          ["fit", "Fit", 115],
          ["materialComposition", "Material", 190],
          ["careInstructions", "Care", 190],
          ["notes", "Notes", 220],
        ] as const) {
          add(
            helper.accessor(
              ({ proposal }) => proposalApparelFields(proposal)[key] ?? "",
              {
                id: key,
                header: label,
                size,
                cell: ({ getValue }) => (
                  <span
                    className="line-clamp-4"
                    title={getValue() || undefined}
                  >
                    {getValue() || "—"}
                  </span>
                ),
              },
            ),
          );
        }
        add(
          helper.accessor(
            ({ proposal }) => proposalApparelFields(proposal).categoryId,
            {
              id: "category",
              header: "Category",
              size: 175,
              enableSorting: false,
              cell: ({ getValue }) => {
                const id = getValue();
                return id ? (
                  <EntityRefLink entity="productCategory" id={id} />
                ) : (
                  "—"
                );
              },
            },
          ),
        );
        add(
          helper.accessor(
            ({ proposal }) =>
              proposalApparelFields(proposal).tags?.join(", ") ?? "",
            {
              id: "tags",
              header: "Tags",
              size: 190,
              cell: ({ getValue }) => (
                <span className="line-clamp-4" title={getValue() || undefined}>
                  {getValue() || "—"}
                </span>
              ),
            },
          ),
        );
      }),
    [imagesById, ownerName, runLocationId],
  );

  const rowSelection = useMemo<RowSelectionState>(
    () => Object.fromEntries(Array.from(selected, (id) => [id, true as const])),
    [selected],
  );
  const config = {
    actions: [
      { ...productPhotoEditor, id: "bulk-edit", label: "Bulk edit" },
      { ...receivePhotoEditor, id: "receive-into", label: "Receive into" },
    ].map((action) => ({
      id: action.id,
      label: action.label,
      preserveSelection: true,
      availability: (items: CubbyRow<ReviewRow>[]) =>
        items.every(({ original }) =>
          action.fields.every((field) => canEdit(original.proposal, field)),
        )
          ? { status: "available" as const }
          : {
              status: "disabled" as const,
              reason: "Some selected proposals require individual review.",
            },
      onExecute: async (items: CubbyRow<ReviewRow>[]) => {
        setEditor({
          ...action,
          rows: items.map(({ original }) => original.proposal),
        });
        return { success: true };
      },
    })),
  };
  const bulk = useBulkActions<ReviewRow>({
    config,
    selection: {
      rowSelection,
      onRowSelectionChange: (update) => {
        if (!busy)
          onSelect(Object.keys(functionalUpdate(update, rowSelection)));
      },
    },
  });
  const table = useLocalTable({
    rows,
    columns,
    getRowId,
    selection: {
      canSelect,
      rowSelection: bulk.rowSelection,
      onRowSelectionChange: bulk.onRowSelectionChange,
    },
  });
  const groups = useLocalGrouping({ table, getRowId, options: grouping });

  return (
    <TableActions value={cellActions}>
      <TableDensityOverrideContext value={photoDensity}>
        <RTable
          table={table}
          ariaLabel="Photo review table"
          embedded
          fillContainer
          showColumnMenu
          groupConfig={groups.groupConfig}
          bulkActionBar={
            bulk.selectedCount ? (
              <ListBulkActionBar
                table={table}
                config={config}
                state={bulk}
                disabled={busy}
              />
            ) : undefined
          }
        />
      </TableDensityOverrideContext>
      {editor ? (
        <BulkEditDialogBody
          entity={editor.entity}
          items={editor.rows.map((proposal) => {
            const product =
              proposal.product.kind === "create"
                ? proposal.product.create
                : null;
            return {
              id: proposal.groupKey,
              name: proposalDisplayName(proposal),
              size: product?.size,
              color: product?.color,
              brandId: product?.brandId,
              locationId: proposal.inventory?.locationId,
            };
          })}
          fieldKeys={editor.fields}
          itemNoun="Proposal"
          description="Save changes to the selected proposals. Approve them to apply the changes."
          suggestions={false}
          isPending={busy}
          onOpenChange={(open) => {
            if (!open) setEditor(null);
          }}
          onSubmit={async (patch) => {
            try {
              await save(editor.rows, photoTablePatch.parse(patch));
              setEditor(null);
            } catch (error) {
              if (error instanceof PartialPhotoSave) {
                setEditor({ ...editor, rows: editor.rows.slice(error.saved) });
              }
              throw error;
            }
          }}
        />
      ) : null}
    </TableActions>
  );
}
