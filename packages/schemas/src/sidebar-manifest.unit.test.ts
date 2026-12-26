import { expect, it } from "vite-plus/test";
import {
  NAV_CONTEXT,
  NAV_ROOTS,
  NAV_VISIBLE,
  navDestination,
  navDestinationsIn,
} from "./sidebar-manifest";

it.each(NAV_ROOTS)(
  "keeps $label links in their own section across clients",
  ({ id }) => {
    const links = NAV_CONTEXT[id];
    // Swift uses this prefix so that opening a section leaves existing links in place.
    expect(links.slice(0, NAV_VISIBLE[id].length)).toEqual(NAV_VISIBLE[id]);
    expect(new Set(links).size).toBe(links.length);
    for (const link of links) {
      const destination = navDestination(link);
      expect(destination.root).toBe(id);
      expect(destination.webOnly).not.toBe(true);
    }
  },
);

// Records has a full chooser. The other sections replace their page menus.
it.each(NAV_ROOTS.filter(({ id }) => id !== "records"))(
  "includes every $label page when open",
  ({ id, opens }) => {
    expect(new Set([opens, ...NAV_CONTEXT[id]])).toEqual(
      new Set(navDestinationsIn(id).map((destination) => destination.id)),
    );
  },
);
