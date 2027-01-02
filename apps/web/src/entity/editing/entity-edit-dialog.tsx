import { onlineManager, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type ReactNode,
  Suspense,
  use,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { z } from "zod";

import { entityDetailFor } from "~/entity/entity-detail";
import { entityMetadataQueryOptions } from "~/entity/metadata";
import { negotiatedDetail } from "~/entity/presentation/negotiated-detail";
import { Button } from "~/ui/primitives/button";
import { InlineLoadFailure, QueryError } from "~/ui/primitives/error-display";
import { Popover, PopoverContent } from "~/ui/primitives/popover";
import { Overlay } from "~/ui/surfaces/overlay";

import { preloadEditDialogModules } from "./dialog-lazy-loaders";
import type {
  EntityEditIntent as TypedEntityEditIntent,
  EntityEditResultFor,
} from "./intent-types";
import type {
  EditableEntity,
  EntityEditRequest,
  EntityMutationPort,
  EntityEditRecord,
} from "./types";
import type { EntityEditValueBag } from "./value-schema";

/**
 * A dialog request names its intent explicitly: the generic shell has no
 * per-entity default beyond the registry's, and a caller that means "the
 * default" spells it so the presentation lookup (`editor-presentations.tsx`)
 * is a plain key match.
 */
type DialogRequestFor<
  E extends EditableEntity,
  O extends "create" | "update",
> = Omit<EntityEditRequest<E, O>, "surface"> & {
  intent: TypedEntityEditIntent<E, O>;
  /** Project initial values from the baseline the editor actually opens. */
  recordSeed?: (record: EntityEditRecord) => EntityEditValueBag;
};

type SupportedEntityEditDialogRequest = {
  [K in EditableEntity]:
    | DialogRequestFor<K, "create">
    | DialogRequestFor<K, "update">;
}[EditableEntity];

export type EntityEditDialogRequest<E extends EditableEntity = EditableEntity> =
  Extract<SupportedEntityEditDialogRequest, { entity: E }>;

export interface EntityEditDialogProps<E extends EditableEntity> {
  /** Optional source evidence shown beside the existing editor fields. */
  evidence?: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  request: EntityEditDialogRequest<E>;
  onSuccess?: (result: EntityEditResultFor<E>) => void | Promise<void>;
  /** Any accepted submit, including one that changed nothing (no `onSuccess`). */
  onSubmitted?: () => void | Promise<void>;
  /** Own the commit when an editor action must be atomic with another record. */
  onSubmitOverride?: (values: EntityEditValueBag) => Promise<void>;
  /** A local command adapter for a surface whose remote transport is unavailable. */
  mutationPort?: EntityMutationPort;
  /**
   * The row a one-field (`fieldScope`) editor belongs to: the editor opens as
   * a popover beside it instead of a dialog over the page.
   */
  anchor?: Element | null;
  /**
   * Render inside an existing docked responsive surface (the record inspector)
   * so list context remains visible instead of covering it with a modal dialog.
   */
  presentation?: "dialog" | "docked";
  /** Share the inspector read even when an older server omits its plan. */
  baselineSurface?: "inspector";
}

function DockedEditorPending({
  onCancel,
  children,
}: {
  onCancel: () => void;
  children: ReactNode;
}) {
  return (
    <div
      data-docked-editor-loading=""
      className="flex flex-col gap-3 py-2 text-sm text-muted-foreground"
    >
      <div>{children}</div>
      <div className="flex items-center justify-end border-t border-hairline-soft pt-2">
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

export function EntityEditDialog<E extends EditableEntity>(
  props: EntityEditDialogProps<E>,
) {
  if (!props.open || import.meta.env.SSR) return null;
  const docked = props.anchor === undefined && props.presentation === "docked";
  // Loading overlays hand focus to the next editor. Returning it to the
  // launcher on unmount would take it away from the new dialog's input.
  return (
    <Suspense
      fallback={
        props.anchor !== undefined ? null : docked ? (
          <DockedEditorPending onCancel={() => props.onOpenChange(false)}>
            <output>Loading editor…</output>
          </DockedEditorPending>
        ) : (
          <Overlay
            finalFocus={false}
            open={props.open}
            onOpenChange={props.onOpenChange}
            title="Loading editor…"
          >
            <output>Loading editor…</output>
          </Overlay>
        )
      }
    >
      <OpenEntityEditDialog
        key={JSON.stringify([
          props.request.entity,
          props.request.operation,
          props.request.record?.id,
          props.request.intent,
          props.request.fieldScope,
        ])}
        {...props}
      />
    </Suspense>
  );
}

let contentModule:
  | Promise<typeof import("./entity-edit-dialog-content")>
  | undefined;

function loadEditorContent() {
  if (!contentModule) {
    contentModule = import("./entity-edit-dialog-content");
    // SILENT: Metadata can still be loading when this import rejects. The
    // content reader retains the rejection and surfaces it through React.
    void contentModule.catch(() => {});
  }
  return contentModule;
}

function DeferredEntityEditDialogContent<E extends EditableEntity>(
  props: EntityEditDialogProps<E> & { baseline?: EntityEditRecord },
) {
  const { EntityEditDialogContent } = use(loadEditorContent());
  return <EntityEditDialogContent {...props} />;
}

/** Picker/calendar dialogs admit their own entity without suspending the action host. */
function OpenEntityEditDialog<E extends EditableEntity>(
  props: EntityEditDialogProps<E>,
) {
  const online = useSyncExternalStore(
    subscribeOnline,
    () => onlineManager.isOnline(),
    () => true,
  );
  const [admitted, setAdmitted] = useState(
    online || Boolean(props.mutationPort),
  );
  if (!admitted && online) setAdmitted(true);
  const [pinnedRequest] = useState(() =>
    props.request.operation === "update" &&
    !props.mutationPort &&
    negotiatedDetail(props.request.record)
      ? props.request
      : undefined,
  );
  // Code and metadata start together only after the dialog opens.
  void loadEditorContent();
  const metadata = useQuery(entityMetadataQueryOptions(props.request.entity));
  const docked = props.anchor === undefined && props.presentation === "docked";
  if (!admitted || !metadata.data) {
    const body = !admitted ? (
      <output>Waiting for a connection to open the editor…</output>
    ) : metadata.error ? (
      <QueryError query={metadata} />
    ) : (
      <output>Loading editor…</output>
    );
    return (
      <EditorPendingFrame
        anchor={props.anchor}
        docked={docked}
        open={props.open}
        onOpenChange={props.onOpenChange}
        title="Loading editor…"
        body={body}
      />
    );
  }
  preloadEditDialogModules(metadata.data, props.request);
  if (
    pinnedRequest &&
    (negotiatedDetail(pinnedRequest.record)?.revision ||
      pinnedRequest.fieldScope)
  )
    return (
      <DeferredEntityEditDialogContent
        {...props}
        request={pinnedRequest}
        baseline={pinnedRequest.record}
      />
    );
  // A scoped correction owns its reviewed field projection, not a full baseline.
  const request = pinnedRequest ?? props.request;
  if (
    request.operation === "update" &&
    request.record &&
    !request.fieldScope &&
    !props.mutationPort
  )
    return (
      <EntityEditDialogBaseline
        {...props}
        request={request}
        record={request.record}
      />
    );
  return <DeferredEntityEditDialogContent {...props} />;
}

const subscribeOnline = (listener: () => void) =>
  onlineManager.subscribe(listener);

const baselineSchema = z.object({ id: z.string() }).passthrough();

/** Only opening a dependent editor waits for its invalidated full baseline. */
function EntityEditDialogBaseline<E extends EditableEntity>(
  props: EntityEditDialogProps<E> & { record: EntityEditRecord },
) {
  const client = useQueryClient();
  const options = entityDetailFor(
    props.request.entity,
    props.baselineSurface ?? negotiatedDetail(props.record)?.surface,
  ).queryOptions(props.record.id);
  const [needsFresh] = useState(() => {
    const state = client.getQueryState(options.queryKey);
    return !state?.data || state.isInvalidated;
  });
  const [baseline, setBaseline] = useState<EntityEditRecord | undefined>(() =>
    needsFresh
      ? undefined
      : baselineSchema.parse(client.getQueryData(options.queryKey)),
  );
  const query = useQuery({ ...options, enabled: needsFresh && !baseline });
  useEffect(() => {
    if (
      !baseline &&
      query.isSuccess &&
      !query.isPlaceholderData &&
      query.fetchStatus === "idle" &&
      query.data
    )
      setBaseline(baselineSchema.parse(query.data));
  }, [
    baseline,
    query.isSuccess,
    query.isPlaceholderData,
    query.fetchStatus,
    query.data,
  ]);
  if (baseline)
    return <DeferredEntityEditDialogContent {...props} baseline={baseline} />;
  const body = query.error ? (
    <QueryError query={query} />
  ) : query.isSuccess && !query.data ? (
    <InlineLoadFailure error={new Error("This record no longer exists.")} />
  ) : (
    <output>
      {query.fetchStatus === "paused"
        ? "Waiting for a connection to load current values…"
        : "Loading current values…"}
    </output>
  );
  return (
    <EditorPendingFrame
      anchor={props.anchor}
      docked={props.presentation === "docked"}
      open={props.open}
      onOpenChange={props.onOpenChange}
      title="Loading current values…"
      body={body}
    />
  );
}

function EditorPendingFrame({
  anchor,
  docked,
  open,
  onOpenChange,
  title,
  body,
}: {
  anchor?: Element | null;
  docked: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  body: ReactNode;
}) {
  if (anchor !== undefined)
    return (
      <AnchoredEditorPending
        anchor={anchor}
        open={open}
        onOpenChange={onOpenChange}
        body={body}
      />
    );
  if (docked) {
    return (
      <DockedEditorPending onCancel={() => onOpenChange(false)}>
        {body}
      </DockedEditorPending>
    );
  }
  return (
    <Overlay
      finalFocus={false}
      open={open}
      onOpenChange={onOpenChange}
      title={title}
    >
      {body}
    </Overlay>
  );
}

function AnchoredEditorPending({
  anchor,
  open,
  onOpenChange,
  body,
}: {
  anchor?: Element | null;
  open: boolean;
  onOpenChange: (next: boolean) => void;
  body: ReactNode;
}) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverContent
        anchor={anchor}
        side="left"
        align="start"
        aria-label="Loading editor"
      >
        {body}
      </PopoverContent>
    </Popover>
  );
}
