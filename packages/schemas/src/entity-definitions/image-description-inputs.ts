import type { DerivedStoredInput } from "./definition/primitives";

/** Search indexes selected descriptions on direct attachments, including corrections. */
export const imageDescriptionInputs = (
  entityKind: string,
): DerivedStoredInput[] => {
  const owners = [
    {
      table: "EntityAttachment",
      from: "imageId",
      to: "entityId",
      where: { entityKind },
    },
  ];
  return [
    {
      table: "AiAnalysis",
      match: { entityId: "id" },
      where: { entityKind: "image", feature: "image-description" },
      path: owners,
    },
    {
      table: "Image",
      match: { id: "id" },
      columns: [
        "sha256",
        "deletedAt",
        "confirmedDescription",
        "descriptionContentHash",
        "descriptionConfirmedAt",
        "descriptionConfirmationOwner",
      ],
      path: owners,
    },
  ];
};

type AttachedImageInput = Required<
  Pick<DerivedStoredInput, "table" | "match" | "columns" | "path">
>;

/**
 * An owner's attachment rows and their Images, for checks on displayable images.
 * A tuple, because declaration inference cannot follow two array spreads in one list.
 */
export const attachedImageInputs = (
  path: NonNullable<DerivedStoredInput["path"]>,
): [AttachedImageInput, AttachedImageInput] => [
  {
    table: "EntityAttachment",
    match: { entityId: "id" },
    columns: ["deletedAt", "imageId", "purpose", "role"],
    path,
  },
  {
    table: "Image",
    match: { id: "id" },
    columns: [
      "deletedAt",
      "renderStatus",
      "storageStatus",
      "detectedContentType",
    ],
    path: [
      { table: "EntityAttachment", from: "imageId", to: "entityId" },
      ...path,
    ],
  },
];

const PRODUCT_ATTACHMENT_TO_OWNER = {
  table: "EntityAttachment",
  from: "imageId",
  to: "entityId",
  where: { entityKind: "product" },
};

type BorrowedProductCoverSource =
  | { productIdColumn: string; cutoutEligible?: boolean }
  | {
      path: NonNullable<DerivedStoredInput["path"]>;
      cutoutEligible?: boolean;
    }
  | {
      paths: NonNullable<DerivedStoredInput["paths"]>;
      cutoutEligible?: boolean;
    };

/**
 * Search-document cover dependencies for entities that borrow a Product's cover
 * image. Tracks attachment changes (including purpose-only flips), Image
 * displayability/override edits, and (only for cutout-eligible kinds) newly
 * ready transparent cutout derivatives. Returns a fixed tuple so TypeScript's
 * entity declaration inference stays narrow when spread alongside
 * `imageDescriptionInputs`.
 */
export function borrowedProductCoverInputs(
  source: BorrowedProductCoverSource & { cutoutEligible: true },
): [DerivedStoredInput, DerivedStoredInput, DerivedStoredInput];
export function borrowedProductCoverInputs(
  source: BorrowedProductCoverSource & { cutoutEligible?: false },
): [DerivedStoredInput, DerivedStoredInput];
export function borrowedProductCoverInputs(
  source: BorrowedProductCoverSource,
): DerivedStoredInput[] {
  const cutoutEligible = source.cutoutEligible === true;
  const imageColumns = [
    "deletedAt",
    "shortcode",
    "renderStatus",
    "storageStatus",
    "detectedContentType",
    ...(cutoutEligible ? ["useOriginal", "sha256"] : []),
  ];
  const derivativeBase = {
    table: "ImageDerivative",
    columns: ["key", "status", "sourceContentHash", "processorRevision"],
    where: { purpose: "transparent", status: "ready" },
  };

  if ("productIdColumn" in source) {
    return [
      {
        table: "EntityAttachment",
        match: { entityId: source.productIdColumn },
        where: { entityKind: "product" },
      },
      {
        table: "Image",
        match: { id: source.productIdColumn },
        columns: imageColumns,
        path: [PRODUCT_ATTACHMENT_TO_OWNER],
      },
      ...(cutoutEligible
        ? [
            {
              ...derivativeBase,
              match: { imageId: source.productIdColumn },
              path: [PRODUCT_ATTACHMENT_TO_OWNER],
            },
          ]
        : []),
    ];
  }

  if ("path" in source) {
    return [
      {
        table: "EntityAttachment",
        match: { entityId: "id" },
        where: { entityKind: "product" },
        path: source.path,
      },
      {
        table: "Image",
        match: { id: "id" },
        columns: imageColumns,
        path: [PRODUCT_ATTACHMENT_TO_OWNER, ...source.path],
      },
      ...(cutoutEligible
        ? [
            {
              ...derivativeBase,
              match: { imageId: "id" },
              path: [PRODUCT_ATTACHMENT_TO_OWNER, ...source.path],
            },
          ]
        : []),
    ];
  }

  return [
    {
      table: "EntityAttachment",
      match: { entityId: "id" },
      where: { entityKind: "product" },
      paths: source.paths,
    },
    {
      table: "Image",
      match: { id: "id" },
      columns: imageColumns,
      paths: source.paths.map((steps) => [
        PRODUCT_ATTACHMENT_TO_OWNER,
        ...steps,
      ]),
    },
    ...(cutoutEligible
      ? [
          {
            ...derivativeBase,
            match: { imageId: "id" },
            paths: source.paths.map((steps) => [
              PRODUCT_ATTACHMENT_TO_OWNER,
              ...steps,
            ]),
          },
        ]
      : []),
  ];
}
