import { linkEdge } from "./edges";

export const declaredLinkEdges = [
  linkEdge({
    linkKind: "inventorySetProduct",
    from: "inventorySet",
    to: "product",
    fromEnd: {
      role: "association",
      label: "pieces",
      description: "The Product variants an author selected for a saved look.",
    },
    toEnd: {
      role: "history",
      label: "saved looks",
      description:
        "Looks that include this Product variant regardless of its current stock.",
    },
    policies: {
      from: {
        order: 0,
        delete: {
          code: "soft-delete-association",
          effect: "soft-delete",
          description: "Removing a set retires its membership links.",
        },
      },
      to: {
        order: 16,
        delete: {
          code: "block-live-inventory-set-product",
          effect: "block",
          description:
            "Remove the Product from saved looks before deleting it.",
          reason: "CONSTRAINT_VIOLATION",
          label: "saved looks",
          handler: {
            module: "~/domains/product/server/repo/crud",
            export: "refuseProductDeletion",
            argument: "EntityLink[inventorySetProduct].to",
          },
        },
        merge: {
          code: "hold-authored-set-product",
          effect: "block",
          description:
            "Hold a merge that would change a saved look until the merge can be undone.",
        },
      },
    },
  }),
  linkEdge({
    linkKind: "purchaseProduct",
    from: "purchase",
    to: "product",
    fromEnd: {
      role: "association",
      label: "products",
      description:
        "A Product associated with this order; acquisition requires explicit confirmation. Carries no money — spend stays entirely on Expense — so this never doubles as a second ledger path.",
    },
    toEnd: {
      role: "acquisition",
      label: "purchase links",
      description:
        "The vendor order linked to this Product; an unconfirmed link is identity evidence only. Provenance, not money — it exists because an order paid in installments is an `allocation` whose Expenses can never carry a productId, leaving the goods with no path back to the order.",
    },
    policies: {
      from: {
        order: 7,
        delete: {
          code: "soft-delete-association",
          effect: "soft-delete",
          description:
            "Product links are soft-deleted with the purchase; the Products themselves are not.",
        },
        merge: {
          code: "move-dedupe-and-soft-delete-source",
          effect: "move-dedupe",
          description:
            "The absorbed purchase's product links move onto the survivor, skipping products already linked there, and the source links are soft-deleted.",
        },
      },
      to: {
        order: 14,
        delete: {
          code: "block-live-purchase-link",
          effect: "block",
          description:
            "A product recorded against the order that bought it can't be deleted — that link is often the only path back to the purchase, since an installment order's expenses can't carry a product.",
          reason: "PRODUCT_HAS_PURCHASE_LINKS",
          label: "purchase links",
          handler: {
            module: "~/domains/product/server/repo/crud",
            export: "refuseProductDeletion",
            argument: "EntityLink[purchaseProduct].to",
          },
        },
        merge: {
          code: "repoint-or-drop-same-purchase",
          effect: "move-dedupe",
          description:
            "A merged product's purchase links move onto the survivor, skipping orders the survivor is already recorded against.",
          handler: {
            module: "~/domains/product/server/repo/merge",
            export: "productMergeEdgeHandlers",
            member: "movePurchaseLinks",
          },
        },
      },
    },
  }),
  linkEdge({
    linkKind: "purchasePaymentAccount",
    from: "purchase",
    to: "financialAccount",
    fromEnd: {
      role: "reference",
      label: "payment accounts",
      description:
        "A member's assertion that this account paid for the order. When an order has none, its paying accounts are derived on read from its payment evidence; an explicit link always wins. Carries no money.",
    },
    toEnd: {
      role: "reference",
      label: "paid purchases",
      description:
        "A vendor order a member confirmed this account paid for; settlement checks refuse a charge from an account the order names none of.",
    },
    policies: {
      from: {
        order: 8,
        delete: {
          code: "soft-delete-association",
          effect: "soft-delete",
          description:
            "Payment-account links are soft-deleted with the purchase; the accounts themselves are not.",
        },
        merge: {
          code: "move-dedupe-and-soft-delete-source",
          effect: "move-dedupe",
          description:
            "The absorbed purchase's payment-account links move onto the survivor, skipping accounts already linked there, and the source links are soft-deleted.",
        },
      },
      to: {
        order: 2,
        delete: {
          code: "soft-delete-association",
          effect: "soft-delete",
          description:
            "A member's assertion that this account paid an order is soft-deleted with the account; the order's paying accounts fall back to its payment evidence.",
        },
      },
    },
  }),
  linkEdge({
    linkKind: "projectTool",
    from: "project",
    to: "product",
    fromEnd: {
      role: "association",
      label: "reusable resources",
      description:
        "A durable association recording a reusable tool or software Product used on this exact project.",
    },
    toEnd: {
      role: "history",
      label: "project uses",
      description:
        "Durable history that this reusable tool or software Product was used on a household project; deleting the Product would leave that history nameless.",
    },
    policies: {
      from: {
        order: 6,
        delete: {
          code: "soft-delete-association",
          effect: "soft-delete",
          description:
            "Tool-use associations are soft-deleted with the project; the tool Products and their other project history remain.",
        },
      },
      to: {
        order: 15,
        delete: {
          code: "block-live-project-use",
          effect: "block",
          description:
            "A reusable resource with project-use history can't be deleted — detach that history first.",
          reason: "PRODUCT_HAS_PROJECT_USES",
          label: "project uses",
          handler: {
            module: "~/domains/product/server/repo/crud",
            export: "refuseProductDeletion",
            argument: "EntityLink[projectTool].to",
          },
        },
        merge: {
          code: "repoint-or-drop-same-project",
          effect: "move-dedupe",
          description:
            "A merged product's project-use history moves onto the survivor, skipping projects the survivor is already recorded on.",
          handler: {
            module: "~/domains/product/server/repo/merge",
            export: "productMergeEdgeHandlers",
            member: "foldProjectUses",
          },
        },
      },
    },
  }),
  linkEdge({
    linkKind: "gardenEntryPlanting",
    from: "gardenEntry",
    to: "planting",
    fromEnd: {
      role: "history",
      label: "planting associations",
      description:
        "A live association records which growing attempts a garden entry describes.",
    },
    toEnd: {
      role: "history",
      label: "garden entries",
      description:
        "Garden observations and harvests retain the planting they describe.",
    },
    policies: {
      from: {
        order: 1,
        delete: {
          code: "soft-delete-association",
          effect: "soft-delete",
          description:
            "Planting associations are removed with the garden entry; plantings remain.",
        },
      },
      to: {
        order: 0,
        delete: {
          code: "soft-delete-association",
          effect: "soft-delete",
          description:
            "A garden entry outlives the planting it described; only that association is detached.",
          before: {
            module: "~/domains/garden/server/repo/repository",
            export: "plantingDeleteEdgeHandlers",
            member: "auditMemberships",
          },
        },
      },
    },
  }),
  linkEdge({
    linkKind: "productComponent",
    from: "product",
    to: "product",
    quantity: true,
    forbidSelfLink: true,
    acyclic: true,
    onMergeCollision: {
      from: "dedupeEqualQuantityElseRefuse",
      to: "sumQuantity",
    },
    fromEnd: {
      role: "composition",
      label: "kit components",
      description:
        "A row on this Product's own component list — what's inside it, when it's a kit or multi-pack. Deleting the kit takes its component list with it.",
    },
    toEnd: {
      role: "usage",
      label: "kits it's listed inside",
      description:
        "This Product cited as a part of another (kit) Product's component list, with its own quantity. The kit and the part remain independently real products; this only says the part is currently accounted for inside the kit.",
    },
    policies: {
      from: {
        order: 16,
        delete: {
          code: "soft-delete-kit-components",
          effect: "soft-delete",
          description:
            "Deleting a kit takes its own component list with it — the individual component Products are untouched.",
        },
        merge: {
          code: "repoint-or-dedupe-identical-component",
          effect: "move-dedupe",
          description:
            "A merged kit's own component list moves onto the survivor; a part both kits list at the SAME quantity is deduped, and one they list at different quantities refuses the merge rather than inventing or destroying units.",
          handler: {
            module: "~/domains/product/server/repo/merge",
            export: "productMergeEdgeHandlers",
            member: "moveKitComponents",
          },
        },
      },
      to: {
        order: 17,
        delete: {
          code: "block-live-kit-membership",
          effect: "block",
          description:
            "A product still listed inside a live kit's component list can't be deleted — remove it from the kit first.",
          reason: "PRODUCT_HAS_KIT_LINKS",
          label: "kits it's listed inside",
          handler: {
            module: "~/domains/product/server/repo/crud",
            export: "refuseProductDeletion",
            argument: "EntityLink[productComponent].to",
          },
        },
        merge: {
          code: "repoint-or-sum-same-kit",
          effect: "move-dedupe",
          description:
            "Kits that listed a merged product as a part now list the survivor; where one kit listed both, the two quantities are summed into the survivor's row and the absorbed one is soft-deleted.",
          handler: {
            module: "~/domains/product/server/repo/merge",
            export: "productMergeEdgeHandlers",
            member: "moveComponentMemberships",
          },
        },
      },
    },
  }),
  linkEdge({
    linkKind: "taskDependency",
    from: "task",
    to: "task",
    forbidSelfLink: true,
    acyclic: true,
    fromEnd: {
      role: "dependency",
      label: "blocked-by dependencies",
      description:
        "A dependency edge naming this task as the one blocked, waiting on another task to finish first.",
    },
    toEnd: {
      role: "dependency",
      label: "blocking dependencies",
      description:
        "A dependency edge naming this task as the blocker another task is waiting on.",
    },
    policies: {
      from: {
        order: 4,
        delete: {
          code: "soft-delete-dependency",
          effect: "soft-delete",
          description:
            "Blocks/blocked-by dependency links naming the task (or a cascaded subtask) are soft-deleted with it.",
        },
      },
      to: {
        order: 5,
        delete: {
          code: "soft-delete-dependency",
          effect: "soft-delete",
          description:
            "Blocks/blocked-by dependency links naming the task (or a cascaded subtask) are soft-deleted with it.",
        },
      },
    },
  }),
  linkEdge({
    linkKind: "projectDependency",
    from: "project",
    to: "project",
    forbidSelfLink: true,
    acyclic: true,
    fromEnd: {
      role: "dependency",
      label: "blocked-by dependencies",
      description:
        "A dependency edge naming this project as the one blocked, waiting on another project to finish first.",
    },
    toEnd: {
      role: "dependency",
      label: "blocking dependencies",
      description:
        "A dependency edge naming this project as the blocker another project is waiting on.",
    },
    policies: {
      from: {
        order: 7,
        delete: {
          code: "soft-delete-dependency",
          effect: "soft-delete",
          description:
            "Blocks/blocked-by dependency links naming the project are soft-deleted with it.",
        },
      },
      to: {
        order: 8,
        delete: {
          code: "soft-delete-dependency",
          effect: "soft-delete",
          description:
            "Blocks/blocked-by dependency links naming the project are soft-deleted with it.",
        },
      },
    },
  }),
  linkEdge({
    linkKind: "artistMember",
    from: "artist",
    to: "artist",
    forbidSelfLink: true,
    acyclic: true,
    fromEnd: {
      role: "composition",
      label: "members",
      description:
        "Individual or sub-group artists who belong to this group, duo, or collective.",
    },
    toEnd: {
      role: "composition",
      label: "groups",
      description:
        "Groups, duos, or collectives that include this artist as a member.",
    },
    policies: {
      from: {
        order: 2,
        delete: {
          code: "soft-delete-artist-membership",
          effect: "soft-delete",
          description:
            "Membership edges naming the deleted group are soft-deleted; the member artists remain.",
        },
        merge: {
          code: "repoint-or-dedupe-artist-members",
          effect: "move-dedupe",
          description:
            "Member edges move onto the surviving artist, dropping self-links and checking acyclicity.",
          handler: {
            module: "~/domains/artist/server/repo/artist",
            export: "artistMergeEdgeHandlers",
            member: "moveMemberLinks",
          },
        },
      },
      to: {
        order: 3,
        delete: {
          code: "soft-delete-artist-membership",
          effect: "soft-delete",
          description:
            "Membership edges naming the deleted member artist are soft-deleted; the groups remain.",
        },
        merge: {
          code: "repoint-or-dedupe-artist-groups",
          effect: "move-dedupe",
          description:
            "Group memberships move onto the surviving artist, dropping self-links and checking acyclicity.",
          handler: {
            module: "~/domains/artist/server/repo/artist",
            export: "artistMergeEdgeHandlers",
            member: "moveGroupLinks",
          },
        },
      },
    },
  }),
  linkEdge({
    linkKind: "productArtist",
    from: "product",
    to: "artist",
    fromEnd: {
      role: "association",
      label: "artists",
      description:
        "Artists associated with this product (merch, vinyl, poster, tour book, or signature gear).",
    },
    toEnd: {
      role: "association",
      label: "products",
      description:
        "Catalog products associated with this artist (merch, vinyl, posters, or gear).",
    },
    policies: {
      from: {
        order: 18,
        delete: {
          code: "soft-delete-association",
          effect: "soft-delete",
          description:
            "Product-artist links are soft-deleted with the product; the artists remain.",
        },
        merge: {
          code: "repoint-or-dedupe-product-artists",
          effect: "move-dedupe",
          description:
            "A merged product's artist links move onto the survivor, skipping artists already linked there.",
          handler: {
            module: "~/domains/product/server/repo/merge",
            export: "productMergeEdgeHandlers",
            member: "moveProductArtists",
          },
        },
      },
      to: {
        order: 4,
        delete: {
          code: "soft-delete-association",
          effect: "soft-delete",
          description:
            "Product-artist links are soft-deleted with the artist; the products remain.",
        },
        merge: {
          code: "repoint-or-dedupe-artist-products",
          effect: "move-dedupe",
          description:
            "A merged artist's product links move onto the survivor, skipping products already linked there.",
          handler: {
            module: "~/domains/artist/server/repo/artist",
            export: "artistMergeEdgeHandlers",
            member: "moveArtistProducts",
          },
        },
      },
    },
  }),
] as const;
