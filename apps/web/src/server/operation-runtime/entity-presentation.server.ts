import type { EntityActionState } from "@cubby/schemas/action-availability";
import type { ActorContext } from "@cubby/schemas/context";
import type { Entity } from "@cubby/schemas/entity";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { entityKernelFacts } from "@cubby/schemas/entity-manifest";
import { entitySummary } from "@cubby/schemas/entity-summary";

import {
  PRODUCT_CATEGORY_ACTION_READ_FIELDS,
  SHIPMENT_INVESTIGATION_READ_FIELDS,
} from "~/entity/actions/action-read-fields";
import type { ActionVerbId } from "~/entity/actions/action-verbs";
import { planDetailPage } from "~/entity/entity-detail/plan/plan-detail-page";
import type {
  DetailPresentation,
  ListPresentation,
  PresentationRequest,
} from "~/entity/model/read-presentation";
import type { EntityKernelEntity } from "~/server/entity-kernel/contracts";
import { editorRevision } from "~/server/entity-kernel/editor-revision";
import { entityMetadataLoaders } from "~/server/entity-kernel/metadata/loaders";
import { isDirectMember } from "~/server/lib/member-actor";

import { nativeEditorFields } from "./native-editor-fields.server";

type Section = DetailPresentation["sections"][number];

/** Project placement from the existing planner. Read state still belongs to each renderer. */
function detailPlacement(
  entity: Entity,
  surface: PresentationRequest["surface"],
  allowed: ReadonlySet<string>,
): Pick<DetailPresentation, "actions" | "sections"> {
  const input = {
    page: entitySummary[entity].page,
    surface,
    // The subtree filter only changes the view. It has no mutation action state.
    can: (id: string) => id === "include-descendants" || allowed.has(id),
  };
  const pending = planDetailPage({ ...input, loadOf: () => undefined });
  const empty = planDetailPage({
    ...input,
    loadOf: () => ({ state: "empty" }),
  });
  const section = (
    id: string,
    place: Section["place"],
    emptyActions: string[],
  ): Section => ({
    id,
    place,
    folded: pending.linkTargets[id]?.folded ?? false,
    keepWhenEmpty: empty.linkTargets[id]?.place === place,
    emptyActions,
  });
  return {
    actions: [...pending.header.actions],
    sections: [
      ...pending.main.map(({ id, emptyActions }) =>
        section(id, "main", [...emptyActions]),
      ),
      ...pending.side.map(({ id, emptyActions }) =>
        section(id, "side", [...emptyActions]),
      ),
      ...[...pending.tabs, ...pending.moreTabs].map(({ id, emptyActions }) =>
        section(id, "tab", [...emptyActions]),
      ),
      ...pending.more.flatMap((item) =>
        item.kind === "section" &&
        pending.linkTargets[item.id]?.place === "record"
          ? [section(item.id, "record", [])]
          : [],
      ),
    ],
  };
}

export async function entityDetailPresentation(
  entity: EntityKernelEntity,
  request: PresentationRequest,
  actor: ActorContext,
  actions: readonly EntityActionState[],
  detail: unknown,
): Promise<DetailPresentation> {
  const allowed = new Set(
    isDirectMember(actor)
      ? actions.filter(({ enabled }) => enabled).map(({ id }) => id)
      : [],
  );
  const placement = detailPlacement(entity, request.surface, allowed);
  const editor = placement.actions.includes("edit")
    ? await detailEditor(entity, request.surface)
    : undefined;
  return {
    ...request,
    ...placement,
    ...(editor && {
      revision: await editorRevision(
        entity,
        detail,
        request.surface === "native",
      ),
      editor,
    }),
  };
}

interface WebListWorkflow {
  actions: readonly ActionVerbId[];
  readFields?: readonly string[];
}

const receiptActions = ["findReceipt", "investigateOnly"] as const;

/** Existing browser workflows offered on an ordinary list page. Contextual
 * commands such as linking an Email from a Purchase section stay with that section. */
export const webListWorkflows: Readonly<
  Partial<Record<Entity, WebListWorkflow>>
> = {
  email: { actions: ["reclassify"] },
  expense: { actions: [...receiptActions, "markPurchased"] },
  financialTransaction: { actions: receiptActions },
  inventory: { actions: ["discard", "adjustAmount"] },
  product: {
    actions: [...receiptActions, "linkArtists", "recordSale"],
    readFields: PRODUCT_CATEGORY_ACTION_READ_FIELDS,
  },
  purchase: { actions: receiptActions },
  recipe: { actions: ["duplicate"] },
  shipment: {
    actions: [...receiptActions, "findPurchase"],
    readFields: SHIPMENT_INVESTIGATION_READ_FIELDS,
  },
  shopOrder: { actions: receiptActions },
  task: { actions: ["createProjectFrom"] },
};

async function detailEditor(
  entity: EntityKernelEntity,
  surface: PresentationRequest["surface"],
): Promise<DetailPresentation["editor"]> {
  if (surface === "native") {
    const fields = await nativeEditorFields(entity, "update");
    return fields ? { intents: { full: fields } } : undefined;
  }
  const { editIntents } = await entityMetadataLoaders[entity]();
  if (!editIntents?.update.length) return undefined;
  return {
    intents: Object.fromEntries(
      editIntents.update.map((id) => [id, [...(editIntents.fields[id] ?? [])]]),
    ),
  };
}

export async function entityListPresentation(
  entity: Entity,
  request: PresentationRequest,
  actor: ActorContext,
  includeActions: boolean,
): Promise<ListPresentation> {
  const { list, page } = entitySummary[entity];
  const model = entityFieldModels[entity];
  const { fields } = model;
  const columns = fields
    .filter(({ display }) => display.list)
    .sort(
      (a, b) =>
        (a.display.listOrder ?? Infinity) - (b.display.listOrder ?? Infinity),
    );
  const columnId = ({ key, display }: (typeof fields)[number]) =>
    display.columnId ?? key;
  const embedded =
    request.surface === "inspector" ? list.embeddedColumns : null;
  const mobileFields = fields.toSorted(
    (a, b) =>
      (a.display.mobile?.priority ?? Infinity) -
      (b.display.mobile?.priority ?? Infinity),
  );
  const mobileColumns = (slot: keyof ListPresentation["mobile"]) =>
    mobileFields
      .filter(({ display }) => display.mobile?.slot === slot)
      .map(columnId);
  const actions =
    includeActions && isDirectMember(actor)
      ? [
          ...new Set([
            ...(entityKernelFacts[entity].kernelActions.includes("create")
              ? ["create"]
              : []),
            ...(page.actions.includes("edit") ? ["edit"] : []),
            ...list.actions,
            ...(request.surface === "page"
              ? (webListWorkflows[entity]?.actions ?? [])
              : []),
          ]),
        ]
      : [];
  const createFields =
    request.surface === "native" && actions.includes("create")
      ? await nativeEditorFields(entity, "create")
      : undefined;
  return {
    ...request,
    columns: embedded ? [...embedded] : columns.map(columnId),
    hiddenColumns: embedded
      ? []
      : columns.filter(({ display }) => display.listHidden).map(columnId),
    mobile: {
      title: mobileColumns("title"),
      subtitle: mobileColumns("subtitle"),
      meta: mobileColumns("meta"),
      trailing: mobileColumns("trailing"),
    },
    actions,
    ...(createFields && { createFields }),
  };
}
