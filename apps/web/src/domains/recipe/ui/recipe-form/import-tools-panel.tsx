import { cn } from "cn";
import { type FieldValues, useFormContext } from "react-hook-form";

import { GrabRecipeWithChromeButton } from "~/domains/browser-companion/ui/chrome-actions";
import { useStructuredSchema } from "~/entity/editing/structured-schema";
import { childSchema } from "~/entity/editing/structured-value";
import { StructuredValueField } from "~/entity/editing/structured-value-field";
import { roundTo } from "~/lib/round-to";
import { FileDropField } from "~/ui/forms/file-drop-field";
import { FormFieldGroup } from "~/ui/forms/form-field-group";
import { Picker } from "~/ui/forms/picker";
import { AiIcon } from "~/ui/icons/ai.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { CodeIcon } from "~/ui/icons/code.gen";
import { DownloadIcon } from "~/ui/icons/download.gen";
import { ImageIcon } from "~/ui/icons/image.gen";
import { LinkIcon } from "~/ui/icons/link.gen";
import { PasteIcon } from "~/ui/icons/paste.gen";
import { PdfIcon } from "~/ui/icons/pdf.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { FieldLabel } from "~/ui/primitives/field";
import { Input } from "~/ui/primitives/input";
import { Spinner } from "~/ui/primitives/spinner";
import { Textarea } from "~/ui/primitives/textarea";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { formatRichText } from "../richtext";
import {
  IngredientPreviewTable,
  type useIngredientImport,
} from "./ingredient-preview-table";

const TEXT_IMPORT_MODES = [
  {
    value: "prose",
    label: "Extract prose / Markdown",
    icon: <AiIcon />,
  },
  { value: "lines", label: "Line-by-line", icon: <PasteIcon /> },
] as const;

type RichInstruction = Parameters<typeof formatRichText>[0];

export type ImportToolTab = "scrape" | "text" | "photo" | "pdf" | "html";
export type OpenTool = ImportToolTab | null;

export interface StagedImportImage {
  id: string;
  name: string;
  dataUrl: string;
}

export interface StagedImportPdf {
  name: string;
  sizeBytes: number;
  dataBase64: string;
}

const MAX_STAGED_IMAGES = 4;
const LARGE_HTML_DISPLAY_BYTES = 4096;
const AUTO_PARSE_MIN_HTML_CHARS = 200;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${roundTo(bytes / 1024, 1)} KB`;
  return `${roundTo(bytes / (1024 * 1024), 1)} MB`;
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function ImportToolToolbar({
  mode,
  openTool,
  onToggleTool,
}: {
  mode: "create" | "edit";
  openTool: OpenTool;
  onToggleTool: (tool: ImportToolTab) => void;
}) {
  const tools = [
    { id: "scrape" as const, label: "Scrape URL", icon: LinkIcon },
    { id: "text" as const, label: "Paste text", icon: PasteIcon },
    { id: "photo" as const, label: "Photo", icon: ImageIcon },
    { id: "pdf" as const, label: "PDF", icon: PdfIcon },
    { id: "html" as const, label: "Paste HTML", icon: CodeIcon },
  ];
  return (
    <Row wrap align="center" justify="between" gap="sm">
      <span className="eyebrow">
        {mode === "edit" ? "Editing recipe" : "New recipe"}
      </span>
      <Row wrap gap="sm">
        {tools.map((tool) => (
          <Button
            key={tool.id}
            type="button"
            variant="outline"
            size="sm"
            aria-expanded={openTool === tool.id}
            className={cn(openTool === tool.id && "bg-well")}
            onClick={() => onToggleTool(tool.id)}
          >
            <tool.icon className="mr-2 size-3.5" />
            {tool.label}
          </Button>
        ))}
      </Row>
    </Row>
  );
}

/**
 * The recipe's source URL: `meta.url` drawn from `meta`'s structured schema, so an invalid URL is
 * refused inline. The import tools read and fill the same `meta.url` form value.
 */
function RecipeUrlField({
  label,
  placeholder,
}: {
  label: string;
  placeholder: string;
}) {
  const form = useFormContext<FieldValues>();
  const meta = useStructuredSchema("recipe", "meta");
  return (
    <StructuredValueField
      form={form}
      name="meta.url"
      label={label}
      schema={childSchema(meta, "url")}
      placeholder={placeholder}
    />
  );
}

function ScrapeImportPanel({
  open,
  urlValue,
  scrapePending,
  isResolving,
  progress,
  onScrape,
}: {
  open: boolean;
  urlValue: string | null | undefined;
  scrapePending: boolean;
  isResolving: boolean;
  progress: { done: number; total: number };
  onScrape: () => void;
}) {
  return (
    <div
      className={cn(
        "border border-[var(--border)] bg-sheet p-4",
        !open && "hidden",
      )}
    >
      <Stack gap="sm">
        <Row gap="sm" align="end">
          <div className="min-w-0 flex-1">
            <RecipeUrlField
              label="Recipe URL (optional)"
              placeholder="Enter recipe URL"
            />
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onScrape}
            disabled={!urlValue || scrapePending || isResolving}
            className="shrink-0"
          >
            {scrapePending || isResolving ? (
              <Spinner className="mr-1" aria-hidden="true" />
            ) : (
              <DownloadIcon className="mr-1 size-4" />
            )}
            Scrape
          </Button>
          <GrabRecipeWithChromeButton
            url={urlValue}
            disabled={scrapePending || isResolving}
          />
        </Row>
        {isResolving && progress.total > 0 ? (
          <Description size="xs">
            Resolving ingredients {progress.done}/{progress.total}…
          </Description>
        ) : null}
      </Stack>
    </div>
  );
}

function PhotoImportPanel({
  open,
  images,
  contextText,
  onContextTextChange,
  onAddImageFiles,
  onRemoveImage,
  pending,
  isResolving,
  onExtract,
}: {
  open: boolean;
  images: readonly StagedImportImage[];
  contextText: string;
  onContextTextChange: (value: string) => void;
  onAddImageFiles: (files: FileList | File[]) => void;
  onRemoveImage: (id: string) => void;
  pending: boolean;
  isResolving: boolean;
  onExtract: () => void;
}) {
  return (
    <Stack
      gap="sm"
      className={cn(
        "border border-[var(--border)] bg-sheet p-4",
        !open && "hidden",
      )}
    >
      <FileDropField
        accept="image/jpeg,image/png,image/webp,image/gif"
        label="Drop recipe photos or screenshots here"
        description={`Up to ${MAX_STAGED_IMAGES} images (JPEG, PNG, WebP, GIF) — e.g. cookbook spreads or recipe cards`}
        multiple
        disabled={images.length >= MAX_STAGED_IMAGES}
        onFilesAdded={(files) => {
          if (files.length > 0) onAddImageFiles(files);
        }}
      />

      {images.length > 0 && (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {images.map((image) => (
            <div
              key={image.id}
              className="relative overflow-hidden rounded border border-[var(--border)] bg-well/30"
            >
              <img
                src={image.dataUrl}
                alt={image.name}
                className="h-24 w-full object-cover"
              />
              <Button
                type="button"
                variant="secondary"
                size="sm"
                aria-label={`Remove ${image.name}`}
                className="absolute top-1 right-1 size-6 p-0"
                onClick={() => onRemoveImage(image.id)}
              >
                <CloseIcon className="size-3.5" />
              </Button>
              <div className="truncate px-1.5 py-1 text-2xs text-muted-foreground">
                {image.name}
              </div>
            </div>
          ))}
        </div>
      )}

      <FormFieldGroup label="Optional note">
        <Input
          placeholder="E.g. 'Only extract the sauce on the right page'"
          value={contextText}
          onChange={(event) => onContextTextChange(event.target.value)}
        />
      </FormFieldGroup>

      <Row align="center" justify="between" gap="sm">
        <Description size="xs">
          {images.length}/{MAX_STAGED_IMAGES} photos staged
        </Description>
        <Button
          type="button"
          variant="default"
          size="sm"
          onClick={onExtract}
          disabled={images.length === 0 || pending || isResolving}
        >
          {pending || isResolving ? (
            <Spinner className="mr-1" aria-hidden="true" />
          ) : (
            <AiIcon className="mr-1 size-4" />
          )}
          Extract from photos
        </Button>
      </Row>
    </Stack>
  );
}

function PdfImportPanel({
  open,
  pdf,
  onSelectPdfFile,
  onClearPdf,
  pending,
  isResolving,
  onExtract,
}: {
  open: boolean;
  pdf: StagedImportPdf | null;
  onSelectPdfFile: (file: File) => void;
  onClearPdf: () => void;
  pending: boolean;
  isResolving: boolean;
  onExtract: () => void;
}) {
  return (
    <Stack
      gap="sm"
      className={cn(
        "border border-[var(--border)] bg-sheet p-4",
        !open && "hidden",
      )}
    >
      <FileDropField
        accept=".pdf,application/pdf"
        label="Drop a recipe PDF here"
        description="Exported web recipes, handouts, or scanned recipe sheets (up to 20 MB)"
        onFilesAdded={(files) => {
          const file = files[0];
          if (file) onSelectPdfFile(file);
        }}
      />

      {pdf && (
        <Row
          align="center"
          justify="between"
          gap="sm"
          className="rounded border border-[var(--border)] bg-well/30 px-3 py-2 text-sm"
        >
          <Row align="center" gap="sm" className="min-w-0">
            <PdfIcon className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate font-medium">{pdf.name}</span>
            <Description as="span" size="xs" className="shrink-0">
              {formatBytes(pdf.sizeBytes)}
            </Description>
          </Row>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Remove PDF"
            className="size-6 p-0"
            onClick={onClearPdf}
          >
            <CloseIcon className="size-3.5" />
          </Button>
        </Row>
      )}

      <Row align="center" justify="end">
        <Button
          type="button"
          variant="default"
          size="sm"
          onClick={onExtract}
          disabled={!pdf || pending || isResolving}
        >
          {pending || isResolving ? (
            <Spinner className="mr-1" aria-hidden="true" />
          ) : (
            <AiIcon className="mr-1 size-4" />
          )}
          Extract from PDF
        </Button>
      </Row>
    </Stack>
  );
}

/**
 * The one-time import tooling for the recipe form: a toolbar that toggles
 * between collapsible panels — URL scrape, paste-text (unstructured prose/
 * Markdown extraction + instant line-by-line preview), recipe photos/
 * screenshots, PDF upload, and paste-HTML fallback. All state and import
 * handlers live in {@link RecipeForm}; this component is the panel chrome.
 */
export function ImportToolsPanel({
  mode,
  openTool,
  onToggleTool,
  urlValue,
  textImportMode,
  onTextImportModeChange,
  proseInput,
  onProseInputChange,
  textImportIngredients,
  onTextImportIngredientsChange,
  textImportInstructions,
  onTextImportInstructionsChange,
  htmlInput,
  onHtmlInputChange,
  onPasteHtml,
  stagedImages,
  imageContextText,
  onImageContextTextChange,
  onAddImageFiles,
  onRemoveImage,
  stagedPdf,
  onSelectPdfFile,
  onClearPdf,
  ingredientLines,
  instructionLines,
  richInstructions,
  ingredientImport,
  linePreviewIsCurrent,
  isResolving,
  progress,
  scrapePending,
  parseHtmlPending,
  extractTextPending,
  extractImagePending,
  extractPdfPending,
  onScrape,
  onParseHtml,
  onExtractText,
  onExtractImages,
  onExtractPdf,
  onImportAll,
}: {
  mode: "create" | "edit";
  openTool: OpenTool;
  onToggleTool: (tool: ImportToolTab) => void;
  urlValue: string | null | undefined;
  textImportMode: "prose" | "lines";
  onTextImportModeChange: (mode: "prose" | "lines") => void;
  proseInput: string;
  onProseInputChange: (value: string) => void;
  textImportIngredients: string;
  onTextImportIngredientsChange: (value: string) => void;
  textImportInstructions: string;
  onTextImportInstructionsChange: (value: string) => void;
  htmlInput: string;
  onHtmlInputChange: (value: string) => void;
  onPasteHtml: (html: string) => void;
  stagedImages: readonly StagedImportImage[];
  imageContextText: string;
  onImageContextTextChange: (value: string) => void;
  onAddImageFiles: (files: FileList | File[]) => void;
  onRemoveImage: (id: string) => void;
  stagedPdf: StagedImportPdf | null;
  onSelectPdfFile: (file: File) => void;
  onClearPdf: () => void;
  ingredientLines: string[];
  instructionLines: string[];
  richInstructions: RichInstruction[];
  ingredientImport: ReturnType<typeof useIngredientImport>;
  linePreviewIsCurrent: boolean;
  isResolving: boolean;
  progress: { done: number; total: number };
  scrapePending: boolean;
  parseHtmlPending: boolean;
  extractTextPending: boolean;
  extractImagePending: boolean;
  extractPdfPending: boolean;
  onScrape: () => void;
  onParseHtml: () => void;
  onExtractText: () => void;
  onExtractImages: () => void;
  onExtractPdf: () => void;
  onImportAll: () => void;
}) {
  return (
    <>
      <ImportToolToolbar
        mode={mode}
        openTool={openTool}
        onToggleTool={onToggleTool}
      />

      <ScrapeImportPanel
        open={openTool === "scrape"}
        urlValue={urlValue}
        scrapePending={scrapePending}
        isResolving={isResolving}
        progress={progress}
        onScrape={onScrape}
      />

      {/* Paste-text panel: supports full unstructured prose/Markdown extraction
          AND quick line-by-line parsing with instant browser WASM preview. */}
      <Stack
        gap="sm"
        className={cn(
          "border border-[var(--border)] bg-sheet p-4",
          openTool !== "text" && "hidden",
        )}
      >
        <Row wrap align="center" justify="between" gap="sm">
          <Picker
            mode="segmented"
            label="Text import mode"
            options={TEXT_IMPORT_MODES}
            value={textImportMode}
            onValueChange={(value) => {
              const mode = TEXT_IMPORT_MODES.find(
                (option) => option.value === value,
              );
              if (mode) onTextImportModeChange(mode.value);
            }}
          />
          <Description size="xs">
            {textImportMode === "prose"
              ? "Paste a full recipe, newsletter, or Markdown note — extracts title, yield, times, sections, and steps."
              : "Paste separate ingredient and instruction lists for instant local parsing."}
          </Description>
        </Row>

        {textImportMode === "prose" ? (
          <>
            <FormFieldGroup label="Recipe text, Markdown, or email">
              <Textarea
                placeholder="Paste any recipe text, newsletter, or Markdown notes here…"
                value={proseInput}
                onChange={(event) => onProseInputChange(event.target.value)}
                rows={8}
              />
            </FormFieldGroup>
            <Row align="center" justify="end">
              <Button
                type="button"
                variant="default"
                size="sm"
                onClick={onExtractText}
                disabled={
                  !proseInput.trim() || extractTextPending || isResolving
                }
              >
                {extractTextPending || isResolving ? (
                  <Spinner className="mr-1" aria-hidden="true" />
                ) : (
                  <AiIcon className="mr-1 size-4" />
                )}
                Extract recipe
              </Button>
            </Row>
          </>
        ) : (
          <>
            {/* Ingredients: textarea + pills preview */}
            <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
              <FormFieldGroup label="Ingredients (one per line)">
                <Textarea
                  placeholder="1 cup flour&#10;2 eggs&#10;1/2 tsp salt"
                  value={textImportIngredients}
                  onChange={(e) =>
                    onTextImportIngredientsChange(e.target.value)
                  }
                  rows={6}
                />
              </FormFieldGroup>
              <div>
                <FieldLabel>Parsed Ingredients</FieldLabel>
                <div className="mt-2 min-h-[120px] rounded border border-[var(--border)] bg-well/30 p-2">
                  <IngredientPreviewTable ingredientLines={ingredientLines} />
                </div>
              </div>
            </div>

            {/* Instructions: textarea + preview */}
            <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
              <FormFieldGroup label="Instructions (one per line)">
                <Textarea
                  placeholder="Preheat oven to 350°F&#10;Mix dry ingredients&#10;Add wet ingredients"
                  value={textImportInstructions}
                  onChange={(e) =>
                    onTextImportInstructionsChange(e.target.value)
                  }
                  rows={6}
                />
              </FormFieldGroup>
              <div>
                <FieldLabel>Instructions Preview</FieldLabel>
                <div className="mt-2 min-h-[120px] rounded border border-[var(--border)] bg-well/30 p-2">
                  {richInstructions.length > 0 ? (
                    <Stack
                      as="ol"
                      gap="sm"
                      className="list-decimal pl-4 text-sm"
                    >
                      {richInstructions.map((richItems, index) => (
                        <li
                          // oxlint-disable-next-line react/no-array-index-key -- Instructions are a positional authored list without stable ids, and duplicate lines are valid.
                          key={index}
                        >
                          {formatRichText(richItems)}
                        </li>
                      ))}
                    </Stack>
                  ) : (
                    <Description as="div">
                      Enter instructions to see preview
                    </Description>
                  )}
                </div>
              </div>
            </div>

            {/* Import button */}
            <Row align="center" justify="between">
              <Description as="div">
                {ingredientImport.totalCount > 0 && (
                  <>
                    {ingredientImport.matchedCount}/
                    {ingredientImport.totalCount} ingredients matched
                    {ingredientImport.missingCount > 0 && (
                      <span className="text-warning-ink">
                        {" "}
                        ({ingredientImport.missingCount} will be created)
                      </span>
                    )}
                  </>
                )}
              </Description>
              <Button
                type="button"
                variant="default"
                size="sm"
                onClick={onImportAll}
                disabled={
                  !linePreviewIsCurrent ||
                  ingredientImport.isLoading ||
                  ingredientImport.isImporting ||
                  (ingredientLines.length === 0 &&
                    instructionLines.length === 0)
                }
              >
                {ingredientImport.isImporting ? (
                  <Spinner className="mr-1" aria-hidden="true" />
                ) : (
                  <DownloadIcon className="mr-1 size-4" />
                )}
                {ingredientImport.missingCount > 0
                  ? `Import All (create ${ingredientImport.missingCount})`
                  : "Import All"}
              </Button>
            </Row>
          </>
        )}
      </Stack>

      <PhotoImportPanel
        open={openTool === "photo"}
        images={stagedImages}
        contextText={imageContextText}
        onContextTextChange={onImageContextTextChange}
        onAddImageFiles={onAddImageFiles}
        onRemoveImage={onRemoveImage}
        pending={extractImagePending}
        isResolving={isResolving}
        onExtract={onExtractImages}
      />

      <PdfImportPanel
        open={openTool === "pdf"}
        pdf={stagedPdf}
        onSelectPdfFile={onSelectPdfFile}
        onClearPdf={onClearPdf}
        pending={extractPdfPending}
        isResolving={isResolving}
        onExtract={onExtractPdf}
      />

      {/* Paste-HTML panel — fallback when a URL scrape is blocked. Open the
          page in your browser, View Source, copy all, and paste it here. */}
      <Stack
        gap="sm"
        className={cn(
          "border border-[var(--border)] bg-sheet p-4",
          openTool !== "html" && "hidden",
        )}
      >
        <RecipeUrlField
          label="Source URL"
          placeholder="https://example.com/the-recipe (auto-detected from pasted HTML if blank)"
        />
        <FormFieldGroup label="Page HTML">
          {htmlInput.length > 0 &&
          (parseHtmlPending ||
            isResolving ||
            htmlInput.length >= LARGE_HTML_DISPLAY_BYTES) ? (
            <Row
              align="center"
              justify="between"
              gap="sm"
              className="rounded border border-[var(--border)] bg-well/30 px-3 py-2.5 text-sm"
            >
              <Row align="center" gap="sm" className="min-w-0">
                {parseHtmlPending || isResolving ? (
                  <Spinner className="shrink-0" aria-hidden="true" />
                ) : (
                  <CodeIcon className="size-4 shrink-0 text-muted-foreground" />
                )}
                <span className="truncate font-medium">
                  {parseHtmlPending
                    ? `Pasted ${formatBytes(byteLength(htmlInput))} of HTML — parsing…`
                    : isResolving && progress.total > 0
                      ? `Pasted ${formatBytes(byteLength(htmlInput))} of HTML — resolving ingredients ${progress.done}/${progress.total}…`
                      : isResolving
                        ? `Pasted ${formatBytes(byteLength(htmlInput))} of HTML — resolving ingredients…`
                        : `Pasted ${formatBytes(byteLength(htmlInput))} of HTML`}
                </span>
                {!parseHtmlPending && !isResolving && !urlValue ? (
                  <Description as="span" size="xs" className="shrink-0">
                    Enter a Source URL above to parse
                  </Description>
                ) : null}
              </Row>
              {!parseHtmlPending && !isResolving ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label="Clear pasted HTML"
                  className="size-6 shrink-0 p-0"
                  onClick={() => onHtmlInputChange("")}
                >
                  <CloseIcon className="size-3.5" />
                </Button>
              ) : null}
            </Row>
          ) : (
            <Textarea
              placeholder="Paste the full page HTML here — it will auto-detect the source URL and parse immediately"
              value={htmlInput}
              onChange={(e) => onHtmlInputChange(e.target.value)}
              onPaste={(event) => {
                if (parseHtmlPending || isResolving) return;
                const pasted =
                  event.clipboardData.getData("text/plain") ||
                  event.clipboardData.getData("text/html");
                if (!pasted) return;
                const looksLikeHtml =
                  (pasted.includes("<") && pasted.includes(">")) ||
                  pasted.length >= AUTO_PARSE_MIN_HTML_CHARS;
                if (!looksLikeHtml) return;
                event.preventDefault();
                onPasteHtml(pasted);
              }}
              rows={5}
              className="font-mono text-xs"
            />
          )}
        </FormFieldGroup>
        <Row align="center" justify="between" gap="sm">
          <Description size="xs">
            Pasting HTML auto-fills the canonical URL when blank and parses
            immediately.
          </Description>
          <Button
            type="button"
            variant="default"
            size="sm"
            onClick={onParseHtml}
            disabled={
              !htmlInput.trim() || !urlValue || parseHtmlPending || isResolving
            }
            className="shrink-0"
          >
            {parseHtmlPending || isResolving ? (
              <Spinner className="mr-1" aria-hidden="true" />
            ) : (
              <DownloadIcon className="mr-1 size-4" />
            )}
            Parse HTML
          </Button>
        </Row>
      </Stack>
    </>
  );
}
