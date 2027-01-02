import type {
  ArtistShortcode,
  ProductShortcode,
} from "@cubby/schemas/identifiers";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityDetailFor } from "~/entity/entity-detail";
import { EntityReferencePicker } from "~/entity/picker/entity-reference-picker";
import { outing } from "~/integrations/tanstack-query/generated/domains/outing.gen";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import { AddIcon } from "~/ui/icons/add.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { EditIcon } from "~/ui/icons/edit.gen";
import { Alert } from "~/ui/primitives/alert";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { showErrorToast } from "~/ui/primitives/error-toast";
import { LoadingLine } from "~/ui/primitives/loading-line";
import {
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "~/ui/primitives/popover";
import { Overlay } from "~/ui/surfaces/overlay";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

interface ProductArtistRef {
  id: ArtistShortcode;
  name: string;
}

function addArtistToDraft(
  prev: readonly ProductArtistRef[],
  item: ComboboxItem<ArtistShortcode>,
): ProductArtistRef[] {
  return prev.some((existing) => existing.id === item.id)
    ? [...prev]
    : [...prev, { id: item.id, name: item.name }];
}

function removeArtistFromDraft(
  prev: readonly ProductArtistRef[],
  id: ArtistShortcode,
): ProductArtistRef[] {
  return prev.filter((item) => item.id !== id);
}

function sameArtistSet(
  left: readonly ProductArtistRef[],
  right: readonly ProductArtistRef[],
): boolean {
  if (left.length !== right.length) return false;
  const leftSorted = left.map((item) => item.id).sort();
  const rightSorted = right.map((item) => item.id).sort();
  return leftSorted.every((id, index) => id === rightSorted[index]);
}

function ArtistDraftEditorBody({
  draft,
  onAdd,
  onRemove,
  disabled,
  error,
}: {
  draft: readonly ProductArtistRef[];
  onAdd: (item: ComboboxItem<ArtistShortcode>) => void;
  onRemove: (id: ArtistShortcode) => void;
  disabled: boolean;
  error: string | null;
}) {
  const selectedIds = useMemo(
    () => new Set(draft.map((item) => item.id)),
    [draft],
  );

  const mapItems = useCallback(
    (items: ComboboxItem<ArtistShortcode>[]) =>
      items.filter((item) => !selectedIds.has(item.id)),
    [selectedIds],
  );

  return (
    <Stack gap="sm">
      {draft.length > 0 ? (
        <Row wrap gap="xs">
          {draft.map((item) => (
            <span
              key={item.id}
              className="inline-flex h-6 items-center gap-1 rounded-chip border border-border bg-well pr-1 pl-2 text-xs font-medium text-foreground"
            >
              <span
                aria-hidden="true"
                className="size-1.5 shrink-0 rounded-full bg-domain-plan"
              />
              <span className="max-w-44 truncate">{item.name}</span>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onRemove(item.id)}
                aria-label={`Remove ${item.name}`}
                className="inline-flex size-4 items-center justify-center rounded-sm text-muted-foreground hover:bg-fill-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
              >
                <CloseIcon className="size-3" />
              </button>
            </span>
          ))}
        </Row>
      ) : (
        <Description size="xs">
          No artists linked yet. Search below or create a new artist.
        </Description>
      )}

      <EntityReferencePicker
        entity="artist"
        label="Add artist"
        placeholder="Search or create artist..."
        creatable
        disabled={disabled}
        value={null}
        mapItems={mapItems}
        setValue={(next) => {
          if (next) {
            onAdd(next);
          }
        }}
      />

      {error ? <Alert variant="destructive">{error}</Alert> : null}
    </Stack>
  );
}

function useSaveProductArtists({
  productId,
  initialArtists,
  onSaved,
}: {
  productId: ProductShortcode;
  initialArtists: readonly ProductArtistRef[];
  onSaved: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const previousIdsRef = useRef<ArtistShortcode[]>([]);

  const undoMutation = useMutation({
    ...outing.setProductArtists.mutationOptions(),
    onSuccess: () => {
      toast.success("Artist links restored");
    },
    onError: (err) => {
      showErrorToast(err);
    },
  });

  const saveMutation = useMutation({
    ...outing.setProductArtists.mutationOptions(),
    onSuccess: (result, variables) => {
      setError(null);
      onSaved();
      const previousIds = previousIdsRef.current;
      const auditEntryKey = result.auditEntryKey;
      toast.success(
        variables.artistIds.length === 0
          ? "Artist links cleared"
          : "Artists updated",
        auditEntryKey
          ? {
              action: {
                label: "Undo",
                onClick: () => {
                  undoMutation.mutate({
                    productId,
                    artistIds: previousIds,
                    undoEntryKey: auditEntryKey,
                  });
                },
              },
            }
          : undefined,
      );
    },
    onError: (err) => {
      setError(getErrorMessage(err));
    },
  });

  const save = (artistIds: ArtistShortcode[]) => {
    previousIdsRef.current = initialArtists.map((item) => item.id);
    saveMutation.mutate({
      productId,
      artistIds,
    });
  };

  return {
    save,
    isPending: saveMutation.isPending,
    error,
    clearError: () => setError(null),
  };
}

/**
 * Compact Popover editor on desktop; switches to an Overlay dialog on phones
 * or when opened from the Product actions menu.
 */
export function ProductArtistsField({
  productId,
  productName,
  linkedArtists,
}: {
  productId: ProductShortcode;
  productName: string;
  linkedArtists: readonly ProductArtistRef[];
}) {
  const isMobile = useIsMobile();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<ProductArtistRef[]>(() => [
    ...linkedArtists,
  ]);

  const { save, isPending, error, clearError } = useSaveProductArtists({
    productId,
    initialArtists: linkedArtists,
    onSaved: () => setOpen(false),
  });

  const handleOpenChange = (next: boolean) => {
    if (next) {
      setDraft([...linkedArtists]);
      clearError();
    }
    setOpen(next);
  };

  const dirty = !sameArtistSet(draft, linkedArtists);

  const handleAdd = (item: ComboboxItem<ArtistShortcode>) => {
    setDraft((prev) => addArtistToDraft(prev, item));
  };

  const handleRemove = (id: ArtistShortcode) => {
    setDraft((prev) => removeArtistFromDraft(prev, id));
  };

  const handleSave = () => {
    save(draft.map((item) => item.id));
  };

  const triggerLabel = linkedArtists.length > 0 ? "Edit" : "Add artist";

  const triggerButton = (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      mobileSize="touch"
      aria-label={
        linkedArtists.length > 0
          ? `Edit linked artists for ${productName}`
          : `Add artist to ${productName}`
      }
      className="h-6 border border-dashed border-border px-2 text-xs text-muted-foreground hover:border-solid hover:border-primary hover:bg-link-surface hover:text-primary"
      onClick={isMobile ? () => handleOpenChange(true) : undefined}
    >
      {linkedArtists.length > 0 ? (
        <EditIcon className="size-3" />
      ) : (
        <AddIcon className="size-3" />
      )}
      <span>{triggerLabel}</span>
    </Button>
  );

  return (
    <Row wrap align="center" gap="xs">
      {linkedArtists.map((artist) => (
        <EntityRefLink
          key={artist.id}
          entity="artist"
          id={artist.id}
          name={artist.name}
        />
      ))}

      {isMobile ? (
        <>
          {triggerButton}
          <Overlay
            open={open}
            onOpenChange={handleOpenChange}
            title="Link artists"
            description={productName}
            size="sm"
            pending={isPending}
            primary={{
              label: "Save",
              pendingLabel: "Saving...",
              pending: isPending,
              disabled: !dirty,
              onClick: handleSave,
            }}
          >
            <ArtistDraftEditorBody
              draft={draft}
              onAdd={handleAdd}
              onRemove={handleRemove}
              disabled={isPending}
              error={error}
            />
          </Overlay>
        </>
      ) : (
        <Popover open={open} onOpenChange={handleOpenChange}>
          <PopoverTrigger render={triggerButton} />
          <PopoverContent
            align="start"
            side="bottom"
            sideOffset={6}
            className="w-80 gap-3"
            onKeyDown={(event) => {
              if (
                (event.metaKey || event.ctrlKey) &&
                event.key === "Enter" &&
                dirty &&
                !isPending
              ) {
                event.preventDefault();
                handleSave();
              }
            }}
          >
            <PopoverHeader>
              <PopoverTitle>Linked artists</PopoverTitle>
              <Description size="xs">
                Credit performers for vinyl, merch, posters, or gear.
              </Description>
            </PopoverHeader>

            <ArtistDraftEditorBody
              draft={draft}
              onAdd={handleAdd}
              onRemove={handleRemove}
              disabled={isPending}
              error={error}
            />

            <Row justify="end" gap="xs" className="border-t border-border pt-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={isPending}
                onClick={() => setOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={!dirty || isPending}
                onClick={handleSave}
              >
                {isPending ? "Saving..." : "Save"}
              </Button>
            </Row>
          </PopoverContent>
        </Popover>
      )}
    </Row>
  );
}

/** Action-menu overlay to link or unlink Artists on eligible Products. */
export function ProductArtistsDialog({
  open,
  onOpenChange,
  productId,
  productName,
  initialArtists,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  productId: ProductShortcode;
  productName: string;
  initialArtists?: readonly ProductArtistRef[];
}) {
  const detailQuery = useQuery({
    ...entityDetailFor("product").queryOptions(productId),
    enabled: open && initialArtists === undefined,
  });

  const resolvedInitial = useMemo<readonly ProductArtistRef[]>(
    () => initialArtists ?? detailQuery.data?.linkedArtists ?? [],
    [initialArtists, detailQuery.data?.linkedArtists],
  );
  const ready = initialArtists !== undefined || detailQuery.data !== undefined;

  const [draft, setDraft] = useState<ProductArtistRef[]>(() => [
    ...resolvedInitial,
  ]);
  const [seeded, setSeeded] = useState<{
    productId: ProductShortcode;
    artists: readonly ProductArtistRef[];
  } | null>(null);

  useEffect(() => {
    if (!open) {
      setSeeded(null);
      return;
    }
    if (!ready) return;
    if (seeded === null || seeded.productId !== productId) {
      setDraft([...resolvedInitial]);
      setSeeded({ productId, artists: [...resolvedInitial] });
      return;
    }
    // Keep tracking server refetches while the member has not edited the draft;
    // once edited, preserve local edits across background refetches.
    if (
      sameArtistSet(draft, seeded.artists) &&
      !sameArtistSet(seeded.artists, resolvedInitial)
    ) {
      setDraft([...resolvedInitial]);
      setSeeded({ productId, artists: [...resolvedInitial] });
    }
  }, [open, ready, productId, seeded, draft, resolvedInitial]);

  const { save, isPending, error, clearError } = useSaveProductArtists({
    productId,
    initialArtists: resolvedInitial,
    onSaved: () => onOpenChange(false),
  });

  const dirty =
    open &&
    ready &&
    seeded?.productId === productId &&
    !sameArtistSet(draft, resolvedInitial);

  return (
    <Overlay
      open={open}
      onOpenChange={(next) => {
        if (!next) clearError();
        onOpenChange(next);
      }}
      title="Link artists"
      description={productName}
      size="sm"
      pending={isPending}
      primary={{
        label: "Save",
        pendingLabel: "Saving...",
        pending: isPending,
        disabled: !dirty,
        onClick: () => {
          if (!dirty) return;
          save(draft.map((item) => item.id));
        },
      }}
    >
      {!ready && detailQuery.isError ? (
        <Stack gap="sm">
          <Alert variant="destructive">
            {getErrorMessage(detailQuery.error)}
          </Alert>
          <Button
            type="button"
            size="sm"
            disabled={detailQuery.isFetching}
            onClick={() => void detailQuery.refetch()}
          >
            Retry loading artists
          </Button>
        </Stack>
      ) : !ready ? (
        <LoadingLine label="Loading linked artists…" />
      ) : (
        <ArtistDraftEditorBody
          draft={draft}
          onAdd={(item) => setDraft((prev) => addArtistToDraft(prev, item))}
          onRemove={(id) => setDraft((prev) => removeArtistFromDraft(prev, id))}
          disabled={isPending}
          error={error}
        />
      )}
    </Overlay>
  );
}
