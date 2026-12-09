import {
  compact_email_html,
  extract_readable_markdown,
  parse_scraped_recipe,
  purchase_cues,
  readable_chars,
  strip_footer_lines,
} from "@cubby/recipebridge/html";

import { instrumentWasm, type ImmutableWasm } from "~/lib/wasm-runtime";

const htmlInstance = {
  compact_email_html,
  extract_readable_markdown,
  parse_scraped_recipe,
  purchase_cues,
  readable_chars,
  strip_footer_lines,
};

/** Worker-only HTML/email/scraper WASM (`cubby-html`), lazily instantiated on first call. */
export const htmlWasm: ImmutableWasm<typeof htmlInstance> =
  instrumentWasm(htmlInstance);
