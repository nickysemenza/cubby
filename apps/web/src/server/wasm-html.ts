import * as htmlModule from "@cubby/recipebridge/html";

import { instrumentWasm, type ImmutableWasm } from "~/lib/wasm-runtime";
import { registerWasmModuleTelemetry } from "~/server/wasm-telemetry";

registerWasmModuleTelemetry("html", htmlModule);

const htmlInstance = {
  compact_email_html: htmlModule.compact_email_html,
  extract_readable_markdown: htmlModule.extract_readable_markdown,
  is_message_reference_id: htmlModule.is_message_reference_id,
  parse_scraped_recipe: htmlModule.parse_scraped_recipe,
  purchase_cues: htmlModule.purchase_cues,
  readable_chars: htmlModule.readable_chars,
  strip_footer_lines: htmlModule.strip_footer_lines,
};

/** Worker-only HTML/email/scraper WASM (`cubby-html`), lazily instantiated on first call. */
export const htmlWasm: ImmutableWasm<typeof htmlInstance> =
  instrumentWasm(htmlInstance);
