import type { Entity } from "@cubby/schemas/entity";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import type { ReactNode } from "react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { z } from "zod";

import {
  DockedEditorHostProvider,
  useCreateDockedEditorHost,
} from "~/entity/editing/docked-editor-guard";
import {
  browserEntityDetailLink,
  entityLabel,
  isBrowserRoutedEntity,
} from "~/entity/entities";
import {
  entityPreviewQueryOptions,
  prefetchEntityPreview,
} from "~/entity/entity-query";
import { readRecordField } from "~/entity/entity-references";
import { recordOpeningState } from "~/entity/navigation/record-opening-state";
import {
  matchesMediaQuery,
  subscribeMediaQuery,
} from "~/lib/hooks/use-media-query";
import { useScopedHotkeys } from "~/lib/hooks/use-scoped-hotkeys";
import { isHostedRecords } from "~/lib/native-workspace/records";
import { SidebarIcon } from "~/ui/icons/sidebar.gen";
import { Button } from "~/ui/primitives/button";
import { Sheet, SheetContent, SheetTitle } from "~/ui/primitives/sheet";
import { INSPECTOR_FLOAT_QUERY } from "~/ui/surfaces/floating-inspector";
import { NestedSheet } from "~/ui/surfaces/overlay";
import { SidePanel } from "~/ui/surfaces/side-panel";

type PeekComponent = typeof import("../entity-detail/entity-peek").EntityPeek;
type PeekCodeState =
  | { kind: "loading" }
  | { kind: "ready"; Component: PeekComponent }
  | { kind: "failed"; error: unknown };
let resolvedPeek: PeekComponent | undefined;
const loadPeek = () =>
  import("../entity-detail/entity-peek").then((module) => {
    resolvedPeek = module.EntityPeek;
    return module;
  });

type Inspector =
  typeof import("../entity-detail/entity-workbench-inspector").EntityWorkbenchInspector;
type InspectorCodeState =
  | { kind: "loading" }
  | { kind: "ready"; Component: Inspector }
  | { kind: "failed"; error: unknown };
let resolvedInspector: Inspector | undefined;
const loadInspector = () =>
  import("../entity-detail/entity-workbench-inspector").then((module) => {
    resolvedInspector = module.EntityWorkbenchInspector;
    return module;
  });

export interface PreviewState {
  entityKind: Entity;
  id: string;
  rowKey: string;
  /** The row's copy of the record's name, shown until the record loads. */
  name?: string;
}

export interface EntityPreviewRendererProps {
  preview: PreviewState;
  onClose: () => void;
}

type EntityPreviewRenderer = (props: EntityPreviewRendererProps) => ReactNode;

interface PreviewIntent {
  preview: PreviewState;
  queryKey: readonly unknown[];
  timer: ReturnType<typeof setTimeout> | null;
  started: boolean;
}

const PREVIEW_INTENT_DELAY_MS = 200;

/** The floating inspector's card (tablet and up) or a phone. */
type PreviewPresentation = "float" | "mobile";

export interface EntityPreviewBrowserOperations {
  navigateToDetail: (
    entity: Entity,
    id: string,
    name?: string,
  ) => void | Promise<void>;
  prefetchDetail: (entity: Entity, id: string) => void | Promise<void>;
  cancelPrefetch: (queryKey: readonly unknown[]) => void | Promise<void>;
}

interface PreviewPresentationPort {
  getSnapshot: () => PreviewPresentation;
  subscribe: (onStoreChange: () => void) => () => void;
}

const previewPresentation = (): PreviewPresentation => {
  if (!globalThis.window) return "mobile";
  return matchesMediaQuery(INSPECTOR_FLOAT_QUERY) ? "float" : "mobile";
};

const subscribePreviewPresentation = (onStoreChange: () => void) => {
  if (!globalThis.window) return () => undefined;
  return subscribeMediaQuery(INSPECTOR_FLOAT_QUERY, onStoreChange);
};

const getServerPreviewPresentation = (): PreviewPresentation => "mobile";

const browserPreviewPresentation: PreviewPresentationPort = {
  getSnapshot: previewPresentation,
  subscribe: subscribePreviewPresentation,
};

type PreviewIdField = "id" | "previewId" | "fdc_id";

export interface EntityPreviewRowData {
  id?: string | number | null;
  previewId?: string | number | null;
  fdc_id?: string | number | null;
  entityKind?: Entity | null;
}

export interface UseEntityPreviewOptions {
  /** Field to use as ID (default: "id") */
  idField?: PreviewIdField;
  /**
   * Opt into the workbench presentation: the floating inspector from tablet
   * up, and canonical navigation-only cards at phone widths. The host renders
   * `floatingInspector` in a `FloatingInspectorLayout` (an RTable `inspector`).
   *
   * Callers that only render PreviewSheet (the search page) stay Sheet-only at
   * every viewport so selecting a row never becomes invisible.
   */
  responsiveInspector?: boolean;
  /**
   * Responsive inspectors normally preserve the canonical phone-detail
   * contract. Specialist workbenches without a complete detail destination
   * may opt into the floating inspector's phone sheet instead.
   */
  mobileBehavior?: "navigate" | "sheet";
  /**
   * Product owns a denser, relationship-aware inspector. The responsive
   * presentation still belongs here so it follows the same selection and
   * close/reopen behavior as every other top-level list.
   */
  renderInspector?: EntityPreviewRenderer;
  /** Explicit browser seam used by deterministic UI harnesses. */
  browserOperations?: EntityPreviewBrowserOperations;
  /** Viewport seam; production reads matchMedia, tests use a memory store. */
  presentationPort?: PreviewPresentationPort;
  /**
   * The Sunroom detail continuum in place of the floating inspector, from
   * tablet up: a click or Space peeks (Level 1), Enter or a double-click expands to
   * the Nested Sheet (Level 2), ⌘Enter opens the dossier route (Level 3).
   * Phones keep the canonical detail route (or `mobileBehavior: "sheet"`).
   */
  continuum?: boolean;
}

/** Which continuum level shows the open record. */
type ContinuumLevel = "peek" | "sheet" | "docked";

// Module-level so its identity never changes across renders — a component
// defined inside the hook body would get a fresh identity on every host
// re-render, forcing React to unmount/remount the Sheet subtree (killing the
// open/close animation and resetting scroll) even when preview hasn't changed.
function PreviewSheetView({
  preview,
  inspector,
  onClose,
}: {
  preview: PreviewState | null;
  inspector: ReactNode;
  onClose: () => void;
}) {
  return (
    <Sheet open={!!preview} onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        side="right"
        showCloseButton={false}
        className="!w-[25rem] !max-w-[calc(100vw-2rem)] overflow-y-auto p-0"
      >
        {preview && (
          <>
            <SheetTitle className="sr-only">
              {entityLabel(preview.entityKind)} {preview.id} preview
            </SheetTitle>
            {inspector}
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

function renderDefaultInspector({
  preview,
  onClose,
}: EntityPreviewRendererProps) {
  return <DeferredInspector preview={preview} onClose={onClose} />;
}

function DeferredPeek(props: Parameters<PeekComponent>[0]) {
  const [state, setState] = useState<PeekCodeState>(() =>
    resolvedPeek
      ? { kind: "ready", Component: resolvedPeek }
      : { kind: "loading" },
  );
  useEffect(() => {
    if (state.kind !== "loading") return;
    let mounted = true;
    void loadPeek().then(
      ({ EntityPeek: Component }) => {
        if (mounted) setState({ kind: "ready", Component });
      },
      (error: unknown) => {
        if (mounted) setState({ kind: "failed", error });
      },
    );
    return () => {
      mounted = false;
    };
  }, [state.kind]);
  if (state.kind === "failed") throw state.error;
  if (state.kind === "loading") return null;
  const EntityPeek = state.Component;
  return <EntityPeek {...props} />;
}

function DeferredInspector({ preview, onClose }: EntityPreviewRendererProps) {
  const [state, setState] = useState<InspectorCodeState>(() =>
    resolvedInspector
      ? { kind: "ready", Component: resolvedInspector }
      : { kind: "loading" },
  );
  useEffect(() => {
    if (state.kind !== "loading") return;
    let mounted = true;
    // A code-only Suspense fallback throttles independent record reveals.
    void loadInspector().then(
      ({ EntityWorkbenchInspector: Component }) => {
        if (mounted) setState({ kind: "ready", Component });
      },
      (error: unknown) => {
        if (mounted) setState({ kind: "failed", error });
      },
    );
    return () => {
      mounted = false;
    };
  }, [state.kind]);
  if (state.kind === "failed") throw state.error;
  const label = entityLabel(preview.entityKind);
  if (state.kind === "loading")
    return (
      <SidePanel
        label={`${label} inspector`}
        eyebrow={label}
        title={
          preview.name ?? (
            <span className="font-normal text-muted-foreground">
              Loading {label.toLowerCase()}…
            </span>
          )
        }
        code={preview.id}
        onClose={onClose}
        closeLabel="Close inspector"
      >
        <output>Loading inspector…</output>
      </SidePanel>
    );
  const EntityWorkbenchInspector = state.Component;
  // Keyed so stepping to another record never shows the previous name.
  return (
    <EntityWorkbenchInspector
      key={`${preview.entityKind}:${preview.id}`}
      entity={preview.entityKind}
      id={preview.id}
      onClose={onClose}
      seedName={preview.name}
    />
  );
}

export function useEntityPreview(
  fixedEntity?: Entity,
  options?: UseEntityPreviewOptions,
) {
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [isInspectorOpen, setInspectorOpen] = useState(false);
  const [level, setLevel] = useState<ContinuumLevel>("peek");
  const presentationPort =
    options?.presentationPort ?? browserPreviewPresentation;
  const presentation = useSyncExternalStore(
    presentationPort.subscribe,
    presentationPort.getSnapshot,
    getServerPreviewPresentation,
  );
  const idField = options?.idField ?? "id";
  const responsiveInspector = options?.responsiveInspector ?? false;
  const mobileBehavior = options?.mobileBehavior ?? "navigate";
  const renderInspector = options?.renderInspector ?? renderDefaultInspector;
  const continuum =
    (options?.continuum ?? false) &&
    options?.renderInspector === undefined &&
    responsiveInspector &&
    presentation === "float";
  const continuumRef = useRef(continuum);
  continuumRef.current = continuum;
  const {
    host: dockedEditorHost,
    clearEditing,
    guardAction,
  } = useCreateDockedEditorHost({
    // Default desktop lists dock into the modeless floating inspector as soon
    // as full record editing begins, keeping the list usable alongside it.
    onEditingStart: () => {
      if (continuumRef.current) setLevel("docked");
    },
  });
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const router = useRouter();
  const productionBrowserOperations = useMemo<EntityPreviewBrowserOperations>(
    () => ({
      navigateToDetail: (entity, id, name) => {
        if (!isBrowserRoutedEntity(entity)) return;
        return navigate({
          ...browserEntityDetailLink(entity, id),
          state: name ? recordOpeningState(id, { title: name }) : undefined,
        });
      },
      prefetchDetail: (entity, id) =>
        prefetchEntityPreview(queryClient, entity, id),
      cancelPrefetch: (queryKey) => {
        // Route loaders share this query before mounting an observer, so an
        // inactive query can already belong to an in-progress navigation.
        if (router.state.status === "pending") return;
        return queryClient.cancelQueries({
          queryKey,
          exact: true,
          type: "inactive",
        });
      },
    }),
    [navigate, queryClient, router],
  );
  const browserOperations =
    options?.browserOperations ?? productionBrowserOperations;
  const intentRef = useRef<PreviewIntent | null>(null);
  const openPreviewRef = useRef<PreviewState | null>(null);
  openPreviewRef.current = isInspectorOpen ? preview : null;
  const isInspectorOpenRef = useRef(isInspectorOpen);
  isInspectorOpenRef.current = isInspectorOpen;
  const levelRef = useRef(level);
  levelRef.current = level;
  // A click or J/K on another row re-targets the open level; a closed
  // continuum always reopens at the peek.
  const openAt = useCallback((next?: ContinuumLevel) => {
    setLevel((current) => next ?? (openPreviewRef.current ? current : "peek"));
    setInspectorOpen(true);
  }, []);

  // Hover warms every preview's data; clicks call this only for the default inspector.
  const prefetchPreview = useCallback(
    (target: PreviewState) => {
      if (isHostedRecords()) return;
      if (continuum) {
        void loadPeek().catch(() => {
          // SILENT: speculative preload; opening owns the import error surface.
        });
      }
      if (
        renderInspector === renderDefaultInspector &&
        (!responsiveInspector ||
          presentation !== "mobile" ||
          mobileBehavior === "sheet")
      ) {
        void loadInspector().catch(() => {
          // SILENT: speculative preload; opening owns the import error surface.
        });
      }
      void browserOperations.prefetchDetail(target.entityKind, target.id);
    },
    [
      browserOperations,
      continuum,
      mobileBehavior,
      presentation,
      renderInspector,
      responsiveInspector,
    ],
  );

  const stopIntent = useCallback(
    (intent: PreviewIntent, cancelStarted: boolean) => {
      if (intent.timer) clearTimeout(intent.timer);
      const open = openPreviewRef.current;
      // A lazy inspector owns its read before its query observer has mounted.
      const opened =
        open?.entityKind === intent.preview.entityKind &&
        open.id === intent.preview.id;
      if (cancelStarted && intent.started && !opened) {
        void browserOperations.cancelPrefetch(intent.queryKey);
      }
      if (intentRef.current === intent) intentRef.current = null;
    },
    [browserOperations],
  );

  useEffect(
    () => () => {
      const intent = intentRef.current;
      if (intent) stopIntent(intent, true);
    },
    [stopIntent],
  );

  // Resolve { entityKind, id } from a row the same way for click + hover.
  // Note: entityKind is handled separately to avoid conflicts with data that
  // has its own entityKind field (search results carry a per-row entityKind).
  const resolveRow = useCallback(
    <T extends EntityPreviewRowData>(row: {
      id?: string;
      original: T;
    }): PreviewState | null => {
      const rowData = row.original;
      const entityKind = fixedEntity ?? rowData.entityKind;
      if (!entityKind) return null;
      const targetId =
        idField === "previewId"
          ? rowData.previewId
          : idField === "fdc_id"
            ? rowData.fdc_id
            : rowData.id;
      if (targetId === undefined || targetId === null) return null;
      const id = String(targetId);
      const rowKey = String(row.id ?? rowData.id ?? id);
      const name = readRecordField(
        rowData,
        entityRoster[entityKind].titleField,
        z.string().catch(""),
      );
      return {
        entityKind,
        id,
        rowKey,
        ...(name ? { name } : {}),
      };
    },
    [fixedEntity, idField],
  );

  // Accept a TanStack Row<T> or a lightweight row with an 'original' property.
  // The row key controls list selection; idField independently identifies the
  // canonical entity target for heterogeneous relationship rosters.
  const onRowClick = useCallback(
    <T extends EntityPreviewRowData>(row: { id?: string; original: T }) => {
      const resolved = resolveRow(row);
      if (!resolved) {
        console.warn("useEntityPreview: could not resolve entity/id from row");
        return;
      }
      if (!isBrowserRoutedEntity(resolved.entityKind)) return;
      if (isHostedRecords()) {
        // The bridge hands this navigation to native, which pushes the record.
        void browserOperations.navigateToDetail(
          resolved.entityKind,
          resolved.id,
        );
        return;
      }
      const open = openPreviewRef.current;
      if (open?.entityKind === resolved.entityKind && open.id === resolved.id) {
        return;
      }
      guardAction(() => {
        const intent = intentRef.current;
        if (
          intent?.preview.entityKind === resolved.entityKind &&
          intent.preview.id === resolved.id
        ) {
          stopIntent(intent, false);
        }
        // Start the record beside its lazy code, rather than after it mounts.
        if (renderInspector === renderDefaultInspector)
          prefetchPreview(resolved);
        clearEditing();
        setPreview(resolved);
        openAt();
      });
    },
    [
      browserOperations,
      clearEditing,
      guardAction,
      openAt,
      prefetchPreview,
      renderInspector,
      resolveRow,
      stopIntent,
    ],
  );

  /** Double-click: the row straight into the Nested Sheet. */
  const onRowOpen = useCallback(
    <T extends EntityPreviewRowData>(row: { id?: string; original: T }) => {
      // The first click of a double-click already opened the hosted record.
      if (isHostedRecords()) return;
      const resolved = resolveRow(row);
      if (!resolved || !isBrowserRoutedEntity(resolved.entityKind)) return;
      const open = openPreviewRef.current;
      if (
        open?.entityKind === resolved.entityKind &&
        open.id === resolved.id &&
        levelRef.current === "docked"
      ) {
        return;
      }
      guardAction(() => {
        if (renderInspector === renderDefaultInspector)
          prefetchPreview(resolved);
        clearEditing();
        setPreview(resolved);
        openAt("sheet");
      });
    },
    [
      clearEditing,
      guardAction,
      openAt,
      prefetchPreview,
      renderInspector,
      resolveRow,
    ],
  );

  /**
   * Inspect an explicitly selected record.
   *
   * Desktop and tablet reuse the exact same current-record state as a row
   * click. Phones continue to use the complete canonical detail route — the
   * selection bar must not introduce a squeezed or second mobile inspector.
   */
  const inspectRow = useCallback(
    <T extends EntityPreviewRowData>(row: { id?: string; original: T }) => {
      const resolved = resolveRow(row);
      if (!resolved || !isBrowserRoutedEntity(resolved.entityKind)) return;

      if (
        isHostedRecords() ||
        (responsiveInspector &&
          presentation === "mobile" &&
          mobileBehavior === "navigate")
      ) {
        guardAction(() => {
          clearEditing();
          void browserOperations.navigateToDetail(
            resolved.entityKind,
            resolved.id,
            resolved.name,
          );
        });
        return;
      }

      const open = openPreviewRef.current;
      if (open?.entityKind === resolved.entityKind && open.id === resolved.id) {
        return;
      }

      guardAction(() => {
        if (renderInspector === renderDefaultInspector)
          prefetchPreview(resolved);
        clearEditing();
        setPreview(resolved);
        openAt();
      });
    },
    [
      browserOperations,
      clearEditing,
      guardAction,
      mobileBehavior,
      openAt,
      presentation,
      prefetchPreview,
      renderInspector,
      resolveRow,
      responsiveInspector,
    ],
  );

  const onRowHover = useCallback(
    <T extends EntityPreviewRowData>(row: { id?: string; original: T }) => {
      const resolved = resolveRow(row);
      if (!resolved || !isBrowserRoutedEntity(resolved.entityKind)) {
        return;
      }

      const previous = intentRef.current;
      if (
        previous?.preview.entityKind === resolved.entityKind &&
        previous.preview.id === resolved.id
      ) {
        return;
      }
      if (previous) stopIntent(previous, true);

      const queryOptions = entityPreviewQueryOptions(
        resolved.entityKind,
        resolved.id,
      );
      const intent: PreviewIntent = {
        preview: resolved,
        queryKey: queryOptions.queryKey,
        timer: null,
        started: false,
      };
      intent.timer = setTimeout(() => {
        intent.timer = null;
        intent.started = true;
        prefetchPreview(resolved);
      }, PREVIEW_INTENT_DELAY_MS);
      intentRef.current = intent;
    },
    [prefetchPreview, resolveRow, stopIntent],
  );

  const onRowHoverEnd = useCallback(
    <T extends EntityPreviewRowData>(row: { id?: string; original: T }) => {
      const resolved = resolveRow(row);
      const intent = intentRef.current;
      if (
        !resolved ||
        !intent ||
        intent.preview.entityKind !== resolved.entityKind ||
        intent.preview.id !== resolved.id
      ) {
        return;
      }
      stopIntent(intent, true);
    },
    [resolveRow, stopIntent],
  );

  // Closing the presentation must not discard the selected record: the row
  // remains current and the table toolbar can reopen it without another click.
  const closePreviewFor = useCallback(
    (afterClose: () => void) => {
      guardAction(() => {
        clearEditing();
        setInspectorOpen(false);
        setLevel("peek");
        afterClose();
      });
    },
    [clearEditing, guardAction],
  );
  const closePreview = useCallback(() => {
    closePreviewFor(() => undefined);
  }, [closePreviewFor]);
  const toggleInspector = useCallback(() => {
    if (isInspectorOpenRef.current) {
      guardAction(() => {
        clearEditing();
        setInspectorOpen(false);
      });
      return;
    }
    setInspectorOpen(true);
  }, [clearEditing, guardAction]);
  const expandPreview = useCallback(() => openAt("sheet"), [openAt]);
  const openDossier = useCallback(() => {
    const open = openPreviewRef.current;
    if (!open) return;
    guardAction(() => {
      clearEditing();
      setInspectorOpen(false);
      setLevel("peek");
      void browserOperations.navigateToDetail(
        open.entityKind,
        open.id,
        open.name,
      );
    });
  }, [browserOperations, clearEditing, guardAction]);
  const setPreviewGuarded = useCallback(
    (
      next:
        | PreviewState
        | null
        | ((current: PreviewState | null) => PreviewState | null),
    ) => {
      const current = openPreviewRef.current;
      const resolved = typeof next === "function" ? next(current) : next;
      if (
        current &&
        resolved &&
        current.entityKind === resolved.entityKind &&
        current.id === resolved.id
      ) {
        setPreview(resolved);
        return;
      }
      guardAction(() => {
        clearEditing();
        setPreview(resolved);
      });
    },
    [clearEditing, guardAction],
  );

  // Space peeks the current row, or puts an open peek away. Keys typed into
  // a field, a control or a dialog stay theirs.
  useScopedHotkeys(
    (event) => {
      if (event.key !== " " || !preview) return false;
      if (isInspectorOpen && level === "peek") closePreview();
      else if (!isInspectorOpen) openAt("peek");
      return true;
    },
    { enabled: continuum, ignoreInteractive: true },
  );

  const inspector = useMemo(
    () =>
      preview ? (
        <DockedEditorHostProvider value={dockedEditorHost}>
          {renderInspector({ preview, onClose: closePreview })}
        </DockedEditorHostProvider>
      ) : null,
    [preview, dockedEditorHost, renderInspector, closePreview],
  );

  // Stable identity as long as preview/closePreview haven't changed, so a
  // host re-render for unrelated reasons (e.g. list background refetch)
  // doesn't remount the sheet — only an actual preview state change does.
  const PreviewSheet = useCallback(
    () => (
      <PreviewSheetView
        preview={!responsiveInspector && isInspectorOpen ? preview : null}
        inspector={inspector}
        onClose={closePreview}
      />
    ),
    [responsiveInspector, isInspectorOpen, preview, inspector, closePreview],
  );

  // The record in the floating inspector: its card from tablet up, its phone
  // sheet where the host opted in. Continuum lists peek instead, and dock into
  // the floating inspector once full record editing begins so the list stays live.
  const dockedInFloating = continuum && level === "docked";
  const floatingInspector =
    (!continuum || dockedInFloating) &&
    responsiveInspector &&
    isInspectorOpen &&
    (presentation === "float" || mobileBehavior === "sheet")
      ? inspector
      : null;

  // Levels 1 and 2 float over the list and reserve no width. The host mounts
  // this inside its table so J/K step the table's own row model.
  const canOpenFull = preview
    ? isBrowserRoutedEntity(preview.entityKind)
    : false;
  const rowOverlay =
    continuum && preview ? (
      <>
        {isInspectorOpen && level === "peek" ? (
          <DeferredPeek
            key={`${preview.entityKind}:${preview.id}`}
            entity={preview.entityKind}
            id={preview.id}
            seedName={preview.name}
            onClose={closePreview}
            onExpand={expandPreview}
            onOpenFull={canOpenFull ? openDossier : undefined}
          />
        ) : null}
        <NestedSheet
          open={isInspectorOpen && level === "sheet"}
          title={`${entityLabel(preview.entityKind)} ${preview.id}`}
          showCloseButton={false}
          onClose={closePreview}
          onOpenFull={canOpenFull ? openDossier : undefined}
        >
          {isInspectorOpen && level === "sheet" ? inspector : null}
        </NestedSheet>
      </>
    ) : null;

  const inspectorToggle = useMemo(
    () =>
      responsiveInspector && presentation !== "mobile" ? (
        <Button
          variant="ghost"
          size="icon-lg"
          className="shrink-0"
          disabled={!preview}
          onClick={toggleInspector}
          aria-label={isInspectorOpen ? "Close inspector" : "Open inspector"}
          aria-pressed={isInspectorOpen}
        >
          <SidebarIcon className="size-4" />
        </Button>
      ) : null,
    [
      responsiveInspector,
      presentation,
      preview,
      isInspectorOpen,
      toggleInspector,
    ],
  );

  return {
    onRowClick,
    onRowOpen: continuum ? onRowOpen : undefined,
    rowOverlay,
    inspectRow,
    onRowHover,
    onRowHoverEnd,
    PreviewSheet,
    floatingInspector,
    inspectorToggle,
    preview,
    setPreview: setPreviewGuarded,
    closePreview,
    closePreviewFor,
    isInspectorOpen,
    presentation,
  };
}
