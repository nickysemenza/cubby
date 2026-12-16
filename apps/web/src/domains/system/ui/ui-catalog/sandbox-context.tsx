import { createContext, useContext } from "react";

/** Synthetic records only; nothing here names a real household. */
export interface UiFixture {
  productName: string;
  productShort: string;
  vendorName: string;
  personName: string;
  locationPath: string;
  sentence: string;
  email: string;
  url: string;
  barcode: string;
  amount: number;
  negativeAmount: number;
  count: number;
  bigCount: number;
  tags: readonly string[];
  spark: readonly number[];
  /** A synthetic record code; render it only through record pills. */
  productCode: string;
  recipeCode: string;
  vendorCode: string;
}

const NORMAL: UiFixture = {
  productName: "Olive oil, extra virgin",
  productShort: "Olive oil",
  vendorName: "Corner Market",
  personName: "Avery Lin",
  locationPath: "Kitchen / Pantry / Shelf B",
  sentence: "Restock before the weekend; the last bottle is half full.",
  email: "avery@example.com",
  url: "https://example.com/olive-oil",
  barcode: "0123456789012",
  amount: 18.49,
  negativeAmount: -4.2,
  count: 12,
  bigCount: 1280,
  tags: ["pantry", "oil", "staple"],
  spark: [3, 5, 2, 6, 4, 7, 5, 8, 6, 4, 7, 9],
  productCode: "PRD-4K7M",
  recipeCode: "RCP-9M2Q",
  vendorCode: "VEN-7Q2X",
};

const WORST: UiFixture = {
  productName:
    "Extra-virgin cold-pressed Koroneiki olive oil, 3 L tin (case of 6) — imported via the Thessaloniki growers' co-operative 🫒 東京の台所用品",
  productShort: "Wolfeschlegelsteinhausenbergerdorff-Ölivenöl",
  vendorName:
    "Ünïcødé Gröçery & Delicatessen Wholesale Partners International (Northern Distribution Centre)",
  personName: "Maximiliana Alexandrovna Wolfeschlegelsteinhausenbergerdorff",
  locationPath:
    "Basement / Utility room / Tall steel shelving unit / Top shelf (left) / Clear bin with the blue lid / Pouch 3",
  sentence:
    "Supercalifragilisticexpialidociousunbreakablestringwithoutanyspacesatall — then a very long sentence that keeps going well past any reasonable line length to prove wrapping, truncation and middle ellipsis all hold up under pressure.",
  email:
    "a.very.long.unbreakable.email.address.for.testing.purposes@subdomain.example-household.co.uk",
  url: "https://example.com/products/extra-virgin-cold-pressed-koroneiki-olive-oil-3l-tin-case-of-6?utm_source=catalog&variant=1234567890",
  barcode: "978020137962401234567890",
  amount: 1234567.89,
  negativeAmount: -98765.43,
  count: 0,
  bigCount: 12345678,
  tags: [
    "pantry",
    "oil",
    "staple",
    "bulk-buy",
    "imported",
    "cold-pressed",
    "Mediterranean",
    "地中海",
    "needs-recount",
    "seasonal",
    "gift",
    "🫒",
  ],
  spark: [0, 0, 120, 1, 0, 999, 3, 0, 0, 450, 2, 0],
  productCode: "PRD-4K7M",
  recipeCode: "RCP-9M2Q",
  vendorCode: "VEN-7Q2X",
};

export type UiTheme = "app" | "light" | "dark" | "split";

interface UiSandbox {
  stress: boolean;
  fixture: UiFixture;
}

const defaultSandbox: UiSandbox = {
  stress: false,
  fixture: NORMAL,
};

const SandboxContext = createContext<UiSandbox>(defaultSandbox);

export function sandboxFor(stress: boolean): UiSandbox {
  return { stress, fixture: stress ? WORST : NORMAL };
}

export const SandboxProvider = SandboxContext.Provider;

/** The fixture for the current Normal / Worst-case toggle. */
export function useFixture(): UiFixture {
  return useContext(SandboxContext).fixture;
}

/** Whether the Worst-case toggle is active. */
export function useStressMode(): boolean {
  return useContext(SandboxContext).stress;
}

/** Which side-by-side pane a specimen renders in; null outside split mode. */
const PaneContext = createContext<"light" | "dark" | null>(null);

export const PaneProvider = PaneContext.Provider;

export function usePane() {
  return useContext(PaneContext);
}

/** A neutral synthetic photo for media specimens (no network, no real record). */
export const SAMPLE_IMAGE_URL = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect width="120" height="120" fill="#ece8df"/><circle cx="60" cy="52" r="26" fill="#156d61"/><rect x="22" y="86" width="76" height="12" rx="6" fill="#8f5812"/></svg>',
)}`;
