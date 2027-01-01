import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { entitySummary } from "@cubby/schemas/entity-summary";
import { summaryFactGroups } from "@cubby/schemas/summary-fact-groups";
import { describe, expect, it } from "vite-plus/test";

import { metadataQueryClient } from "#web/tests/entity-metadata.ts";
import { installFeatures } from "~/domains/registry";
import { webListWorkflows } from "~/entity/actions/action-read-fields";
import { actionVerbs } from "~/entity/actions/action-verbs";
import { entityActionCatalogDescriptors } from "~/entity/actions/entity-actions";
import type { GenericDetailEntity } from "~/entity/entity-detail/detail-record";
import { detailEntities } from "~/entity/model/detail-contracts";
import {
  ensureAllEntityWebPlugins,
  loadedEntityWebPlugins,
} from "~/entity/plugin-registry";
import type { AnyEntityWebPlugin } from "~/entity/plugin-types";

import {
  detailFieldRenderersFor,
  detailRendererCoverage,
} from "./display/detail-field-renderers";
import { isSharedDetailRenderer } from "./display/detail-field-renderers/shared";
import { listRendererCoverage } from "./display/list-field-renderers";
import { controlRendererCoverage } from "./editing/entity-primitive-fields";

const queryClient = await metadataQueryClient();

installFeatures();
await ensureAllEntityWebPlugins();
const detailSlots = Object.fromEntries(
  [...loadedEntityWebPlugins().entries()].flatMap(([entity, plugin]) =>
    plugin.detailSlots ? [[entity, plugin.detailSlots] as const] : [],
  ),
);
const listSlotCoverage = Object.fromEntries(
  [...loadedEntityWebPlugins().entries()].flatMap(([entity, plugin]) =>
    plugin.listSlots ? [[entity, plugin.listSlots] as const] : [],
  ),
);

const entities = Object.keys(entitySummary) as Array<
  keyof typeof entitySummary
>;

/**
 * `edit` is the detail page's own affordance (the hero button and the
 * generic dialog), and a list's `delete` comes from the list contract's own
 * bulk action — neither is a registry verb.
 */
const PAGE_OWNED_DETAIL_VERBS = new Set(["edit"]);
const LIST_CONTRACT_VERBS = new Set(["delete"]);

const covers = (verb: string, entity: string, surfaces: readonly string[]) =>
  entityActionCatalogDescriptors().some(
    (definition) =>
      definition.verb === verb &&
      definition.entities.some((candidate) => candidate === entity) &&
      surfaces.some((surface) =>
        definition.surfaces.some((candidate) => candidate === surface),
      ),
  );

describe("manifest registries", () => {
  it("discovers every domain plugin under its declared entity", async () => {
    const modules = import.meta.glob<{ plugin: AnyEntityWebPlugin }>(
      "../domains/*/ui/plugin.{ts,tsx}",
    );
    for (const load of Object.values(modules)) {
      const { plugin } = await load();
      expect(loadedEntityWebPlugins().get(plugin.entity)).toBe(plugin);
    }
  });

  it("covers every declared renderer and slot with an explicit platform disposition", () => {
    type Disposition = { kind: string; reason?: string };
    type NestedDispositionRegistry = Readonly<
      Record<string, Readonly<Record<string, Disposition>> | undefined>
    >;
    const controls: Readonly<Record<string, Disposition>> =
      controlRendererCoverage();
    const nested = (
      registry: NestedDispositionRegistry,
      entity: string,
      id: string,
    ) => registry[entity]?.[id];
    const missing: string[] = [];
    const unsupportedWithoutReason: string[] = [];
    const inspect = (label: string, disposition: Disposition | undefined) => {
      if (!disposition) missing.push(label);
      if (disposition?.kind === "unsupported" && !disposition.reason?.trim()) {
        unsupportedWithoutReason.push(label);
      }
    };

    for (const entity of entities) {
      for (const field of entityFieldModels[entity].fields) {
        const control = field.control?.renderer;
        if (control) {
          inspect(`control:${control}`, controls[control]);
        }
        const list = field.display.renderer?.list;
        if (list) {
          inspect(
            `list:${entity}.${field.key}:${list}`,
            nested(listRendererCoverage(), entity, list),
          );
        }
        const detail = field.display.renderer?.detail;
        if (detail && !isSharedDetailRenderer(detail)) {
          inspect(
            `detail:${entity}.${field.key}:${detail}`,
            nested(detailRendererCoverage(), entity, detail),
          );
        }
      }
      for (const section of entitySummary[entity].page.sections) {
        if (section.body.kind === "custom") {
          inspect(
            `detail-slot:${entity}.${section.id}`,
            nested(detailSlots, entity, section.id),
          );
        }
      }
      for (const view of entitySummary[entity].list.views) {
        if (typeof view === "object" && view.kind === "slot") {
          inspect(
            `list-slot:${entity}.${view.id}`,
            nested(listSlotCoverage, entity, view.id),
          );
        }
      }
    }

    expect(missing).toEqual([]);
    expect(unsupportedWithoutReason).toEqual([]);
  });

  it("gives every custom record page section a slot that can do what it declares", () => {
    const problems = entities.flatMap((entity) => {
      const { page } = entitySummary[entity];
      return page.sections.flatMap((section) => {
        if (section.body.kind !== "custom") return [];
        const disposition = detailSlots[entity]?.[section.id];
        if (disposition?.kind !== "implemented") return [];
        const slot = disposition.implementation;
        const label = `${entity}.${section.id}`;
        const creates = section.empty.keep?.startsWith("create:") === true;
        return [
          // Hiding a workflow would unmount it and lose its drafts.
          section.body.workflow && (slot.applies || slot.useVisible)
            ? `${label} is a workflow its slot can hide`
            : null,
          creates && !slot.create ? `${label} has no create request` : null,
          creates && slot.untitled ? `${label} has no heading for Add` : null,
          slot.create && !creates
            ? `${label} can create, but declares no whenEmpty`
            : null,
        ].filter((problem) => problem !== null);
      });
    });
    expect(problems).toEqual([]);
  });

  it("keeps a finished run's trace unread until it is opened", () => {
    const { page } = entitySummary.run;
    expect(page.sections.find(({ id }) => id === "trace")).toMatchObject({
      folded: true,
      tab: false,
      selfReporting: false,
      body: { kind: "custom", workflow: false },
    });
  });

  it("names only registered verbs in every detail hero and list action roster", () => {
    const unknown = entities.flatMap((entity) => {
      const { detail, list } = entitySummary[entity];
      return [
        ...detail.hero.actions,
        ...list.actions,
        ...(webListWorkflows[entity]?.actions ?? []),
      ]
        .filter(
          (verb) =>
            !PAGE_OWNED_DETAIL_VERBS.has(verb) && !(verb in actionVerbs),
        )
        .map((verb) => `${entity}.${verb}`);
    });
    expect(unknown).toEqual([]);
  });

  it("has a registry definition for every declared hero verb on the detail surface", () => {
    const uncovered = entities.flatMap((entity) =>
      entitySummary[entity].detail.hero.actions
        .filter(
          (verb) =>
            !PAGE_OWNED_DETAIL_VERBS.has(verb) &&
            !covers(verb, entity, ["detail"]),
        )
        .map((verb) => `${entity}.${verb}`),
    );
    expect(uncovered).toEqual([]);
  });

  it("has a registry definition for every declared list verb on a list surface", () => {
    const uncovered = entities.flatMap((entity) =>
      entitySummary[entity].list.actions
        .filter(
          (verb) =>
            !LIST_CONTRACT_VERBS.has(verb) &&
            !covers(verb, entity, ["row", "selection"]),
        )
        .map((verb) => `${entity}.${verb}`),
    );
    expect(uncovered).toEqual([]);
  });

  it("offers every quick action on the surface that promotes it", () => {
    // Detail quick actions lead the page header; list quick actions lead the
    // row menu, so each needs a definition on exactly that surface.
    const uncovered = entities.flatMap((entity) => {
      const { detail, list } = entitySummary[entity];
      return [
        ...detail.quickActions
          .filter((verb) => !covers(verb, entity, ["detail"]))
          .map((verb) => `${entity}.detail.${verb}`),
        ...list.quickActions
          .filter((verb) => !covers(verb, entity, ["row"]))
          .map((verb) => `${entity}.list.${verb}`),
      ];
    });
    expect(uncovered).toEqual([]);
  });

  // A structured detail field with no domain renderer falls back to readable
  // JSON. That never crashes, but it is a page showing a raw payload — so a
  // new json field has to be claimed here (by a renderer, a reference, a
  // declared format, or a server-composed detail label) rather than land on
  // the page unnoticed.
  it("renders every structured detail field through a renderer, a reference, a declared format or a detail label", () => {
    const generic: readonly GenericDetailEntity[] = [
      ...detailEntities,
      "image",
      "cookbook",
      "run",
    ];
    const unclaimed = generic.flatMap((entity) => {
      const placed = new Set<string>(
        summaryFactGroups(entitySummary[entity]).groups.flat(),
      );
      return entityFieldModels[entity].fields
        .filter(
          (field) =>
            placed.has(field.key) &&
            field.kind === "json" &&
            field.reference === null &&
            field.display.format === null &&
            !("detailLabelPath" in field.display) &&
            !("itemsPath" in field.display) &&
            detailFieldRenderersFor(queryClient, entity)?.[field.key] ===
              undefined,
        )
        .map((field) => `${entity}.${field.key}`);
    });
    expect(unclaimed).toEqual([]);
  });
});
