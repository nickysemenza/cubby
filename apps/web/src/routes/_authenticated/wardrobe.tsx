import { wardrobeInput } from "@cubby/schemas/wardrobe";
import { createFileRoute } from "@tanstack/react-router";

import { WardrobePage } from "~/domains/inventory/ui/wardrobe-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/wardrobe")({
  validateSearch: wardrobeInput.pick({ q: true, color: true }).extend({
    q: wardrobeInput.shape.q.catch(undefined),
    color: wardrobeInput.shape.color.catch(undefined),
  }),
  head: () => ({ meta: [{ title: pageTitle("Wardrobe") }] }),
  component: WardrobePage,
});
