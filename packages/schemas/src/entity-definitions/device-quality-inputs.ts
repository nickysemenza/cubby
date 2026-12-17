import { attachedImageInputs } from "./image-description-inputs";
import type { DerivedStoredInput } from "./definition/primitives";

/** Both the physical device and each install show the same hardware image. */
export function deviceImageInputs(
  through: NonNullable<DerivedStoredInput["path"]> = [],
): DerivedStoredInput[] {
  const device = { table: "Device", from: "productId", to: "id" };
  const product = { table: "Product", from: "brandId", to: "id" };
  return [
    {
      table: "Product",
      match: { id: "id" },
      columns: ["deletedAt", "id", "brandId"],
      path: [device, ...through],
    },
    ...attachedImageInputs([
      { table: "Product", from: "id", to: "id" },
      device,
      ...through,
    ]),
    {
      table: "Vendor",
      match: { id: "id" },
      columns: ["deletedAt", "id"],
      path: [product, device, ...through],
    },
    ...attachedImageInputs([
      { table: "Vendor", from: "id", to: "id" },
      product,
      device,
      ...through,
    ]),
  ];
}
