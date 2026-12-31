import { EMAIL_LINK_STATE_LABEL } from "@cubby/schemas/email-fields";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { cn } from "cn";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { createCubbyColumnCollection } from "~/ui/data-ink/table/table-features";
import { ChipCluster } from "~/ui/domain/chip-cluster";
import { FieldValueMark } from "~/ui/machinery/value-mark";
import { NoneValue } from "~/ui/primitives/none-value";

import type { ListRenderer } from "../list-renderer-types";

const STATE_CLASS = {
  linked: "text-positive",
  suggested: "text-warning-ink",
  dismissed:
    "text-muted-foreground line-through decoration-muted-foreground/50",
  distinct: "text-muted-foreground",
} as const;

/**
 * Each related Purchase with its own link state: on a Vendor page one Email
 * can be linked to one order and dismissed for another.
 */
const purchaseLinks: ListRenderer<"email"> = (helper) =>
  createCubbyColumnCollection((add) => {
    add(
      helper.accessor(
        (row) => {
          const effectiveRowPurchaseLinks = fieldValueOf(
            row.fields.purchaseLinks,
          );
          return effectiveRowPurchaseLinks ?? [];
        },
        {
          id: "purchaseLinks",
          header: "Purchases",
          enableSorting: false,
          meta: { className: "w-56" },
          cell: (info) => {
            const envelope = info.row.original.fields.purchaseLinks;
            const links = fieldValueOf(envelope) ?? [];
            return (
              <FieldValueMark envelope={envelope}>
                {links.length ? (
                  <ChipCluster
                    lines={1}
                    limit={2}
                    items={links.map((link) => ({
                      key: link.purchaseId,
                      label: link.purchaseId,
                      node: (
                        <span className="inline-flex items-center gap-1">
                          <EntityRefLink
                            entity="purchase"
                            id={link.purchaseId}
                          />
                          <span
                            className={cn(
                              "shrink-0 text-2xs",
                              STATE_CLASS[link.state],
                            )}
                          >
                            {EMAIL_LINK_STATE_LABEL[link.state]}
                          </span>
                        </span>
                      ),
                    }))}
                  />
                ) : (
                  <NoneValue />
                )}
              </FieldValueMark>
            );
          },
        },
      ),
    );
  });

export const emailListRenderers = {
  "purchase-links": purchaseLinks,
};
