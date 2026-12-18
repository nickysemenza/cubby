import { getRouteApi } from "@tanstack/react-router";

import { UsdaAlternateIdRedirect } from "~/domains/usda-food/ui/usda-alternate-id-redirect";
import { USDAFoodList } from "~/domains/usda-food/ui/usdafoodlist";
import { listChromePage } from "~/entity/routing/list-page";

export const USDAPage = listChromePage({
  title: "USDA Foods",
  entity: "usda-food",
  page: USDAFoodList,
});

const ndbRoute = getRouteApi("/_authenticated/usda/ndb/$code");

export function USDANDBLookupPage() {
  const { code } = ndbRoute.useParams();
  return (
    <UsdaAlternateIdRedirect
      alternateId={{ kind: "ndb", ndb_number: parseInt(code, 10) }}
      label={`NDB ${code}`}
      notFoundDescription="No USDA food record matched this legacy NDB number."
    />
  );
}

const upcRoute = getRouteApi("/_authenticated/usda/upc/$code");

export function USDAUPCLookupPage() {
  const { code } = upcRoute.useParams();
  return (
    <UsdaAlternateIdRedirect
      alternateId={{ kind: "upc", gtin_upc: code }}
      label={`UPC ${code}`}
      notFoundDescription="No USDA food is linked to that barcode yet."
    />
  );
}
