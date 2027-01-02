import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { RecipeShortcode } from "@cubby/schemas/identifiers";
import { PDF_CONTENT_TYPE } from "@cubby/schemas/image";
import { publicImageUrl } from "@cubby/schemas/image-summary";
import type { ImportRecipe } from "@cubby/schemas/import-recipe";
import { type RecipeServingBounds } from "@cubby/schemas/recipe-shared";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { zodResolver } from "@hookform/resolvers/zod";
import { useDebouncedValue } from "@tanstack/react-pacer";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type FC, useEffect, useId, useMemo, useRef, useState } from "react";
import { Controller, useFieldArray, useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";

import { FoodEditImpactBanner } from "~/domains/nutrition/ui/food-edit-impact-banner";
import { FoodEditUndoBanner } from "~/domains/nutrition/ui/food-edit-undo-banner";
import { EntityPrimitiveFields } from "~/entity/editing/entity-primitive-fields";
import { PendingImageUpload } from "~/entity/entity-media/pending-image-upload";
import { useImageState } from "~/entity/entity-media/use-image-state";
import { PickerField } from "~/entity/forms/picker-field";
import { referenceEntitySearch } from "~/entity/picker/reference-entity-search";
import { useEntityListSource } from "~/entity/picker/with-search-hook";
import { recipe as recipeOperations } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { useMediaQuery } from "~/lib/hooks/use-media-query";
import {
  recipeServingBoundsForRead,
  recipeYieldServingBounds,
  resolveRecipeServingBounds,
} from "~/lib/recipe-servings";
import { FormFieldGroup } from "~/ui/forms/form-field-group";
import {
  FormWrapper,
  getSubmitButtonText,
  UnifiedTextField,
} from "~/ui/forms/form-utils";
import { AddIcon } from "~/ui/icons/add.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { showErrorToast } from "~/ui/primitives/error-details";
import { ConfirmDialog } from "~/ui/surfaces/confirm-dialog";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { parseRichTextSafe } from "../richtext";
import {
  importRecipeToFormPatch,
  recipeFormValuesToCreateInput,
  recipeFormValuesToUpdateInput,
  recipeToFormValues,
} from "./adapters";
import { FieldArrayItemControls } from "./field-array-item-controls";
import { EditorTally, YieldServingsFields } from "./form-strips";
import {
  ImportToolsPanel,
  MAX_STAGED_IMAGES,
  MAX_STAGED_PDF_BYTES,
  type ImportToolTab,
  type OpenTool,
  type StagedImportImage,
  type StagedImportPdf,
} from "./import-tools-panel";
import { IngredientFieldArray } from "./ingredient-field-array";
import {
  useIngredientImport,
  useIngredientResolver,
} from "./ingredient-preview-table";
import { InstructionFieldArray } from "./instruction-field-array";
import {
  parseDraftYield,
  extractCanonicalUrlFromHtml,
} from "./recipe-form-utils";
import { RecipeLivePreview } from "./recipe-live-preview";
import { TagInput } from "./tag-input";
import {
  formSchema,
  type RecipeFormProps,
  type RecipeFormValues,
} from "./types";
import { UnsavedEditsGuard } from "./unsaved-edits-guard";

const CookbookSearch = referenceEntitySearch("cookbook");
const ALLOWED_IMAGE_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);
const markDirty = { shouldDirty: true };

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener(
      "load",
      () => {
        if (typeof reader.result === "string") {
          resolve(reader.result);
        } else {
          reject(new Error(`Could not read ${file.name}`));
        }
      },
      { once: true },
    );
    reader.addEventListener(
      "error",
      () => reject(reader.error ?? new Error(`Could not read ${file.name}`)),
      { once: true },
    );
    reader.readAsDataURL(file);
  });
}

const RecipeDefaultSubstituteField: FC<{
  form: ReturnType<typeof useForm<RecipeFormValues>>;
}> = ({ form }) => {
  const {
    dialog,
    items,
    onSearchChange,
    isLoading,
    onCreateNew,
    onOpenChange,
    ...paging
  } = useEntityListSource("ingredient");
  return (
    <>
      {dialog}
      <PickerField
        store="item"
        entity="ingredient"
        form={form}
        name="defaultSubstituteIngredient"
        label="Default store-bought substitute (Optional)"
        placeholder="None — default to homemade"
        description="Used BY DEFAULT (overriding homemade) in costing, nutrition, and shopping lists whenever another recipe references this sub-recipe. Leave blank if you only want an optional fallback."
        items={items}
        {...paging}
        onSearchChange={onSearchChange}
        isLoading={isLoading}
        onCreateNew={onCreateNew}
        onOpenChange={onOpenChange}
        clearable
      />
    </>
  );
};

const normalizeImportLines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

export const RecipeForm: FC<RecipeFormProps> = (props) => {
  const { mode, isPending, error, onCancel } = props;
  const tagsId = useId();
  const navigate = useNavigate();
  const saveVariant = useMutation({
    ...recipeOperations.saveAsVariant.mutationOptions(),
    onSuccess: async (variant) => {
      toast.success("Recipe variant saved.");
      await navigate({
        to: "/recipes/$shortcode",
        params: { shortcode: variant.id },
        search: { edit: undefined },
      });
    },
  });
  const submitting = isPending || saveVariant.isPending;
  const saveError = saveVariant.error ?? error;
  const {
    handlePendingImagesChange,
    handleRemovedImagesChange,
    getImageData,
    hasImageChanges,
  } = useImageState();
  // Set once a save is submitted so its navigation isn't blocked; a failed
  // save (an error) re-arms the unsaved-edits guard.
  const [saving, setSaving] = useState(false);
  const [imagesPending, setImagesPending] = useState(false);

  // Which import tool panel is open. They're plumbing, not recipe data, so
  // they collapse behind a toolbar; scraping starts open when creating fresh.
  const [openTool, setOpenTool] = useState<OpenTool>(
    mode === "create" ? "scrape" : null,
  );
  const toggleTool = (tool: ImportToolTab) =>
    setOpenTool((current) => (current === tool ? null : tool));

  const [textImportMode, setTextImportMode] = useState<"prose" | "lines">(
    "prose",
  );
  const [proseInput, setProseInput] = useState("");
  const [textImportIngredients, setTextImportIngredients] = useState("");
  const [textImportInstructions, setTextImportInstructions] = useState("");
  // Pasted page HTML, for the parse-only fallback when a URL scrape is blocked.
  const [htmlInput, setHtmlInput] = useState("");
  const [stagedImages, setStagedImages] = useState<StagedImportImage[]>([]);
  const stagedImagesRef = useRef<StagedImportImage[]>([]);
  const updateStagedImages = (
    update: (current: StagedImportImage[]) => StagedImportImage[],
  ) => {
    stagedImagesRef.current = update(stagedImagesRef.current);
    setStagedImages(stagedImagesRef.current);
  };
  const [imageContextText, setImageContextText] = useState("");
  const [stagedPdf, setStagedPdf] = useState<StagedImportPdf | null>(null);
  const pdfReadVersion = useRef(0);
  const importActive = useRef(false);
  const [importing, setImporting] = useState(false);

  const [debouncedIngredients] = useDebouncedValue(textImportIngredients, {
    wait: 200,
  });
  const ingredientLines = useMemo(
    () => normalizeImportLines(debouncedIngredients),
    [debouncedIngredients],
  );

  const [debouncedInstructions] = useDebouncedValue(textImportInstructions, {
    wait: 200,
  });
  const instructionLines = useMemo(
    () => normalizeImportLines(debouncedInstructions),
    [debouncedInstructions],
  );

  const ingredientImport = useIngredientImport(ingredientLines);

  // Parse instructions with rich text highlighting
  // Uses namesForHighlighting which includes parsed names + matched DB names + aliases
  const richInstructions = useMemo(
    () =>
      instructionLines.map((line) =>
        parseRichTextSafe(line, ingredientImport.namesForHighlighting),
      ),
    [instructionLines, ingredientImport.namesForHighlighting],
  );

  // Unified import mutations: URL scrape, HTML, unstructured text, photos, PDF
  const scrapeMutation = useMutation(recipeOperations.scrape.mutationOptions());
  const parseHtmlMutation = useMutation(
    recipeOperations.parseHtml.mutationOptions(),
  );
  const extractTextMutation = useMutation(
    recipeOperations.extractFromText.mutationOptions(),
  );
  const extractImageMutation = useMutation(
    recipeOperations.extractFromImage.mutationOptions(),
  );
  const extractPdfMutation = useMutation(
    recipeOperations.extractFromPdf.mutationOptions(),
  );

  const recipe = mode === "edit" ? props.entity : undefined;
  const [editBaseline] = useState(recipe);
  const initialName = mode === "create" ? props.initialName : undefined;
  const initialUrl = mode === "create" ? props.initialUrl : undefined;
  const autoScrape = mode === "create" ? props.autoScrape : false;

  // Initialize form with default values or existing recipe data
  const wide = useMediaQuery("(min-width: 64rem)");
  const form = useForm<RecipeFormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: recipeToFormValues(recipe, initialName, initialUrl),
  });

  const cookbookChanged = form.formState.dirtyFields.cookbookId;
  const draftServings = useWatch({ control: form.control, name: "servings" });
  const draftYield = useWatch({ control: form.control, name: "yield" });
  const sectionNames = useWatch({
    control: form.control,
    name: "sections",
    compute: (sections) => sections.map((section) => section.name),
  });
  const parsedYield = parseDraftYield(draftYield);
  const draftServingBounds = resolveRecipeServingBounds({
    servings: draftServings,
    yield: parsedYield,
  });
  const originalRange = recipe && recipeYieldServingBounds(recipe.yield);
  const previousServingBounds = recipe
    ? recipeServingBoundsForRead(recipe)
    : null;
  const proposedServings =
    !form.formState.dirtyFields.sections &&
    draftServingBounds &&
    (draftServingBounds.lower !== previousServingBounds?.lower ||
      draftServingBounds.upper !== previousServingBounds?.upper)
      ? draftServingBounds
      : null;

  const {
    fields: sectionFields,
    append: appendSection,
    remove: removeSection,
    move: moveSection,
    replace: replaceSections,
  } = useFieldArray({
    control: form.control,
    name: "sections",
  });

  // Imperative per-section ingredient resolver for scraped recipes.
  const { resolveGroups, isResolving, pendingCount } = useIngredientResolver();

  // Scraped image URL, handed to PendingImageUpload for auto-import.
  const [scrapedImageUrl, setScrapedImageUrl] = useState<string | null>(null);
  // A pending import (URL scrape or pasted HTML) awaiting overwrite confirmation;
  // non-null while the confirm dialog is open. Running it replaces form contents.
  const [pendingImport, setPendingImport] = useState<(() => void) | null>(null);

  const urlValue = useWatch({ control: form.control, name: "meta.url" });

  // Does the form already hold user-entered content a scrape would clobber?
  const formHasContent = () =>
    form
      .getValues("sections")
      .some(
        (s) =>
          (s.ingredients?.length ?? 0) > 0 ||
          (s.instructions?.length ?? 0) > 0 ||
          (s.name?.trim().length ?? 0) > 0,
      );

  // Populate the structured section editor from an imported recipe, preserving
  // section names and boundaries (auto-creates missing ingredients). Shared by
  // both the URL scrape and the pasted-HTML fallback.
  const applyImportResult = async (
    result: ImportRecipe,
    ensureDraftUnchanged: () => void,
  ) => {
    // Resolve each section's ingredient lines into structured form ingredients
    // BEFORE writing anything to the form: this is the only step that can fail,
    // and a half-applied import (recipe name set, no sections) reads as a
    // successful scrape of an empty recipe.
    const ingredientGroups = await resolveGroups(
      result.sections.map((section) => ({
        ingredients: section.ingredients,
        parsedIngredients: section.parsedIngredients,
      })),
    );
    ensureDraftUnchanged();

    const patch = importRecipeToFormPatch(result, {
      name: form.getValues("name"),
      meta: form.getValues("meta"),
      notes: form.getValues("notes"),
    });

    form.setValue("name", patch.name, markDirty);

    replaceSections(
      patch.sections.map((section, i) => ({
        name: section.name,
        ingredients: ingredientGroups[i] ?? [],
        instructions: section.instructions,
      })),
    );

    if (patch.meta !== null) {
      form.setValue("meta", patch.meta, markDirty);
    }

    if (patch.yield != null || patch.servings != null) {
      form.setValue("servings", patch.servings, markDirty);
    }

    if (patch.yield != null) {
      form.setValue("yield", patch.yield, markDirty);
    }

    // Hand any scraped image to PendingImageUpload for auto-import.
    if (result.image?.kind === "url") {
      setScrapedImageUrl(result.image.url);
    }

    // Surface the scraped headnote and notes unless the user already has some.
    form.setValue("notes", patch.notes, markDirty);

    const ingredientCount = ingredientGroups.reduce(
      (sum, group) => sum + group.length,
      0,
    );
    toast.success(
      `Imported ${countLabel(ingredientCount, "ingredient")} across ${countLabel(result.sections.length, "section")}.`,
    );
  };

  // When a scrape can't find a recipe (many sites block bot fetches or hide the
  // recipe behind JS), point the user at the paste-HTML fallback that exists for
  // exactly this case — open that panel with the URL still populated so pasting
  // the page source keeps the recipe's source provenance.
  const offerHtmlFallback = (message: string) => {
    toast.error(message, {
      description: "The site may block scraping. Paste the page HTML instead.",
      action: {
        label: "Try Paste HTML",
        onClick: () => setOpenTool("html"),
      },
    });
  };

  const runImport = async (
    run: (ensureDraftUnchanged: () => void) => Promise<void>,
  ) => {
    if (importActive.current || submitting) return;
    const before = JSON.stringify(form.getValues());
    const ensureDraftUnchanged = () => {
      if (before !== JSON.stringify(form.getValues())) {
        throw new Error(
          "Recipe changed during import. Retry to apply it to this draft.",
        );
      }
    };
    importActive.current = true;
    setImporting(true);
    try {
      await run(ensureDraftUnchanged);
    } catch (error) {
      showErrorToast(error, "Could not import recipe");
    } finally {
      importActive.current = false;
      setImporting(false);
    }
  };

  const doScrape = async (ensureDraftUnchanged: () => void) => {
    if (!urlValue) return;
    let result;
    try {
      result = await scrapeMutation.mutateAsync(urlValue);
    } catch (error) {
      offerHtmlFallback(`Couldn't scrape that URL: ${getErrorMessage(error)}`);
      return;
    }
    if (!result?.sections.length) {
      offerHtmlFallback("No recipe found at that URL.");
      return;
    }
    await applyImportResult(result, ensureDraftUnchanged);
  };

  const applyStructuredImport = async ({
    extract,
    emptyMessage,
    errorFallback,
    onSuccess,
    ensureDraftUnchanged,
  }: {
    extract: () => Promise<ImportRecipe | null | undefined>;
    emptyMessage: string;
    errorFallback?: string;
    onSuccess: () => void;
    ensureDraftUnchanged: () => void;
  }) => {
    try {
      const result = await extract();
      if (!result?.sections.length) {
        toast.error(emptyMessage);
        return;
      }
      await applyImportResult(result, ensureDraftUnchanged);
      onSuccess();
      setOpenTool(null);
    } catch (error) {
      if (errorFallback) showErrorToast(error, errorFallback);
      else throw error;
    }
  };

  // Parse pasted page HTML and populate the form — fallback for blocked scrapes.
  // Accepts explicit overrides so onPaste can invoke parse immediately without
  // waiting for React state to flush.
  const doParseHtml = async (
    ensureDraftUnchanged: () => void,
    override?: { html?: string; url?: string },
  ) => {
    const html = override?.html ?? htmlInput;
    const url = (override?.url ?? urlValue)?.trim();
    if (!html.trim() || !url) return;
    await applyStructuredImport({
      extract: async () => {
        const result = await parseHtmlMutation.mutateAsync({ html, url });
        return result && { ...result, url: result.url ?? url };
      },
      emptyMessage: "No recipe found in that HTML.",
      onSuccess: () => setHtmlInput(""),
      ensureDraftUnchanged,
    });
  };

  const handleAddImageFiles = async (files: FileList | File[]) => {
    let skipped = 0;
    for (const file of Array.from(files)) {
      if (!ALLOWED_IMAGE_MIME_TYPES.has(file.type)) {
        toast.error(
          `Unsupported image format for "${file.name}". Use JPEG, PNG, WebP, or GIF.`,
        );
        continue;
      }
      if (stagedImagesRef.current.length >= MAX_STAGED_IMAGES) {
        skipped++;
        continue;
      }
      try {
        const dataUrl = await readFileAsDataUrl(file);
        if (stagedImagesRef.current.length >= MAX_STAGED_IMAGES) {
          skipped++;
          continue;
        }
        updateStagedImages((current) => [
          ...current,
          { id: crypto.randomUUID(), name: file.name, dataUrl },
        ]);
      } catch (readError) {
        showErrorToast(readError, `Could not read ${file.name}`);
      }
    }
    if (skipped > 0) {
      toast.error(
        `Skipped ${countLabel(skipped, "photo")}. You can attach at most ${MAX_STAGED_IMAGES}.`,
      );
    }
  };

  const handleRemoveImage = (id: string) => {
    updateStagedImages((current) => current.filter((image) => image.id !== id));
  };

  const handleSelectPdfFile = async (file: File) => {
    const version = ++pdfReadVersion.current;
    if (
      file.type !== "application/pdf" &&
      !file.name.toLowerCase().endsWith(".pdf")
    ) {
      toast.error("Please select a PDF file.");
      return;
    }
    if (file.size > MAX_STAGED_PDF_BYTES) {
      toast.error("PDF exceeds the 20 MB limit.");
      return;
    }
    setStagedPdf(null);
    try {
      const dataUrl = await readFileAsDataUrl(file);
      if (version !== pdfReadVersion.current) return;
      setStagedPdf({
        name: file.name,
        sizeBytes: file.size,
        dataBase64: dataUrl,
      });
    } catch (readError) {
      if (version === pdfReadVersion.current) {
        showErrorToast(readError, `Could not read ${file.name}`);
      }
    }
  };

  const doExtractText = async (ensureDraftUnchanged: () => void) => {
    if (!proseInput.trim()) return;
    await applyStructuredImport({
      extract: () =>
        extractTextMutation.mutateAsync({
          text: proseInput,
          url: urlValue?.trim() ? urlValue.trim() : undefined,
        }),
      emptyMessage: "No recipe found in that text.",
      errorFallback: "Could not import recipe from text",
      onSuccess: () => setProseInput(""),
      ensureDraftUnchanged,
    });
  };

  const doExtractImages = async (ensureDraftUnchanged: () => void) => {
    if (stagedImages.length === 0) return;
    await applyStructuredImport({
      extract: () =>
        extractImageMutation.mutateAsync({
          images: stagedImages.map((image) => image.dataUrl),
          contextText: imageContextText.trim() || undefined,
        }),
      emptyMessage: "No recipe found in those photos.",
      errorFallback: "Could not import recipe from photos",
      onSuccess: () => {
        const importedImageIds = new Set(stagedImages.map(({ id }) => id));
        updateStagedImages((current) =>
          current.filter(({ id }) => !importedImageIds.has(id)),
        );
        setImageContextText("");
      },
      ensureDraftUnchanged,
    });
  };

  const doExtractPdf = async (ensureDraftUnchanged: () => void) => {
    if (!stagedPdf) return;
    await applyStructuredImport({
      extract: () =>
        extractPdfMutation.mutateAsync({
          dataBase64: stagedPdf.dataBase64,
          filename: stagedPdf.name,
        }),
      emptyMessage: "No recipe found in that PDF.",
      errorFallback: "Could not import recipe from PDF",
      onSuccess: () => {
        pdfReadVersion.current++;
        setStagedPdf(null);
      },
      ensureDraftUnchanged,
    });
  };

  // Guard an import behind a confirmation when it would overwrite existing work.
  const confirmOrRun = (run: () => void) => {
    if (importActive.current || submitting) return;
    if (formHasContent()) {
      setPendingImport(() => run);
      return;
    }
    run();
  };
  const handleScrape = () => {
    if (!urlValue) return;
    confirmOrRun(() => void runImport(doScrape));
  };
  const handleParseHtml = () => {
    if (!htmlInput.trim() || !urlValue) return;
    confirmOrRun(() => void runImport(doParseHtml));
  };
  const handlePasteHtml = (pasted: string) => {
    setHtmlInput(pasted);
    const existingUrl = form.getValues("meta.url")?.trim() || null;
    const extractedUrl = existingUrl
      ? null
      : extractCanonicalUrlFromHtml(pasted);
    const resolvedUrl = existingUrl ?? extractedUrl;
    if (resolvedUrl) {
      confirmOrRun(
        () =>
          void runImport((ensureDraftUnchanged) =>
            doParseHtml(ensureDraftUnchanged, {
              html: pasted,
              url: resolvedUrl,
            }),
          ),
      );
    }
  };
  const handleExtractText = () => {
    if (!proseInput.trim()) return;
    confirmOrRun(() => void runImport(doExtractText));
  };
  const handleExtractImages = () => {
    if (stagedImages.length === 0) return;
    confirmOrRun(() => void runImport(doExtractImages));
  };
  const handleExtractPdf = () => {
    if (!stagedPdf) return;
    confirmOrRun(() => void runImport(doExtractPdf));
  };

  // A shared/deep-linked URL (PWA share target or the "Import from URL" entry
  // point) auto-runs the scrape once on mount so the user lands on a populated
  // form instead of a blank one they have to re-trigger by hand. The ref guards
  // against re-firing on re-renders (and React 18 StrictMode's double-mount).
  const autoScrapeFired = useRef(false);
  useEffect(() => {
    if (autoScrapeFired.current || !autoScrape) return;
    autoScrapeFired.current = true;
    if (initialUrl) void runImport(doScrape);
    // oxlint-disable-next-line react/exhaustive-deps -- mount-only — initialUrl/autoScrape are fixed per form instance and doScrape reads the current URL off the form
  }, []);

  // Handle import - auto-creates missing ingredients and populates form
  const linePreviewIsCurrent =
    debouncedIngredients === textImportIngredients &&
    debouncedInstructions === textImportInstructions;
  const handleImportAll = () => {
    if (!linePreviewIsCurrent || ingredientImport.isLoading) return;
    if (!ingredientLines.length && !instructionLines.length) return;
    confirmOrRun(
      () =>
        void runImport(async (ensureDraftUnchanged) => {
          const structuredIngredients = ingredientLines.length
            ? await ingredientImport.importAll()
            : undefined;
          if (structuredIngredients?.length === 0) {
            throw new Error("No ingredients could be parsed from those lines.");
          }
          ensureDraftUnchanged();

          const structuredInstructions = instructionLines.map((inst) => ({
            instruction: inst,
          }));

          const currentSections = form.getValues("sections");
          if (currentSections.length > 0) {
            if (structuredIngredients) {
              form.setValue(
                "sections.0.ingredients",
                structuredIngredients,
                markDirty,
              );
            }
            if (structuredInstructions.length > 0) {
              form.setValue(
                "sections.0.instructions",
                structuredInstructions,
                markDirty,
              );
            }
          } else {
            replaceSections([
              {
                name: null,
                ingredients: structuredIngredients ?? [],
                instructions: structuredInstructions,
              },
            ]);
          }

          setTextImportIngredients("");
          setTextImportInstructions("");
          setOpenTool(null);
        }),
    );
  };

  const handleSubmit = (values: RecipeFormValues) => {
    if (submitting || imagesPending || importActive.current) return;
    saveVariant.reset();
    if (mode === "create") {
      setSaving(true);
      props.onCreate(recipeFormValuesToCreateInput(values, getImageData(true)));
    } else if (mode === "edit" && recipe && editBaseline) {
      const updateData = recipeFormValuesToUpdateInput(
        values,
        editBaseline,
        getImageData(),
        hasImageChanges(),
      );

      if (updateData) {
        if (
          updateData.data.sections &&
          JSON.stringify(recipeToFormValues(recipe).sections) !==
            JSON.stringify(recipeToFormValues(editBaseline).sections)
        ) {
          toast.error(
            "Recipe sections changed elsewhere. Copy your edits before reopening the recipe.",
          );
          return;
        }
        setSaving(true);
        props.onEdit(updateData);
      } else if (onCancel) {
        // If no changes, just run the cancel function
        onCancel();
      }
    }
  };

  const buttonText = getSubmitButtonText(mode);

  return (
    <FormWrapper
      form={form}
      onSubmit={handleSubmit}
      error={saveError}
      isPending={submitting || importing || imagesPending}
      onCancel={onCancel}
      submitButtonText={buttonText}
      stickyFooter
      footerStart={
        mode === "edit" && recipe ? (
          <Row gap="sm" align="center" wrap>
            <Button
              type="button"
              variant="outline"
              disabled={
                submitting || importing || imagesPending || cookbookChanged
              }
              onClick={(event) => {
                if (!event.currentTarget.form?.reportValidity()) return;
                void form.handleSubmit((values) => {
                  if (
                    submitting ||
                    imagesPending ||
                    importActive.current ||
                    cookbookChanged
                  )
                    return;
                  const draft = recipeFormValuesToCreateInput(
                    values,
                    getImageData(true),
                  );
                  const originalCover = fieldValueOf(
                    recipe.fields.images,
                  )?.find((image) => image.contentType !== PDF_CONTENT_TYPE);
                  setSaving(true);
                  saveVariant.mutate({
                    sourceRecipeId: recipe.id,
                    cloneSourceImage:
                      !originalCover ||
                      !getImageData().removeImageIds?.includes(
                        originalCover.id,
                      ),
                    recipe: draft,
                  });
                })();
              }}
            >
              {saveVariant.isPending ? "Saving variant…" : "Save as variant"}
            </Button>
            {cookbookChanged ? (
              <Description size="xs">
                Save or undo the cookbook change before creating a variant.
              </Description>
            ) : (
              <EditorTally control={form.control} />
            )}
          </Row>
        ) : (
          <EditorTally control={form.control} />
        )
      }
    >
      <UnsavedEditsGuard
        control={form.control}
        imagesChanged={hasImageChanges()}
        released={saving && !saveError}
      />
      {recipe && (
        <RecipeEditImpact
          recipeId={recipe.id}
          proposedServings={proposedServings}
        />
      )}
      <fieldset
        className="@container min-w-0"
        disabled={submitting}
        inert={submitting}
      >
        <div className="grid min-w-0 items-start gap-6 @5xl:grid-cols-[minmax(0,1fr)_20rem]">
          <div className="@container min-w-0 space-y-4">
            <EntityPrimitiveFields
              entity="recipe"
              mode={mode}
              section="identity"
              options={{ name: { placeholder: "Enter recipe name" } }}
            />
            <fieldset disabled={importing || submitting}>
              <ImportToolsPanel
                mode={mode}
                openTool={openTool}
                onToggleTool={toggleTool}
                urlValue={urlValue}
                textImportMode={textImportMode}
                onTextImportModeChange={setTextImportMode}
                proseInput={proseInput}
                onProseInputChange={setProseInput}
                textImportIngredients={textImportIngredients}
                onTextImportIngredientsChange={setTextImportIngredients}
                textImportInstructions={textImportInstructions}
                onTextImportInstructionsChange={setTextImportInstructions}
                htmlInput={htmlInput}
                onHtmlInputChange={setHtmlInput}
                onPasteHtml={handlePasteHtml}
                stagedImages={stagedImages}
                imageContextText={imageContextText}
                onImageContextTextChange={setImageContextText}
                onAddImageFiles={(files) => void handleAddImageFiles(files)}
                onRemoveImage={handleRemoveImage}
                stagedPdf={stagedPdf}
                onSelectPdfFile={(file) => void handleSelectPdfFile(file)}
                onClearPdf={() => {
                  pdfReadVersion.current++;
                  setStagedPdf(null);
                }}
                ingredientLines={ingredientLines}
                instructionLines={instructionLines}
                richInstructions={richInstructions}
                ingredientImport={ingredientImport}
                linePreviewIsCurrent={linePreviewIsCurrent}
                isResolving={isResolving}
                pendingCount={pendingCount}
                scrapePending={scrapeMutation.isPending}
                parseHtmlPending={parseHtmlMutation.isPending}
                extractTextPending={extractTextMutation.isPending}
                extractImagePending={extractImageMutation.isPending}
                extractPdfPending={extractPdfMutation.isPending}
                onScrape={handleScrape}
                onParseHtml={handleParseHtml}
                onExtractText={handleExtractText}
                onExtractImages={handleExtractImages}
                onExtractPdf={handleExtractPdf}
                onImportAll={handleImportAll}
              />
            </fieldset>

            <Stack gap="sm">
              <Row align="center" justify="between">
                <h2 className="my-0 text-sm font-semibold">Recipe sections</h2>
              </Row>

              {sectionFields.map((sectionField, sectionIndex) => (
                <Section
                  key={sectionField.id}
                  className="border-t border-border pt-4"
                  title={`Section ${sectionIndex + 1}${sectionNames[sectionIndex] ? `: ${sectionNames[sectionIndex]}` : ""}`}
                  headingAs="h3"
                  compact
                  actions={
                    <FieldArrayItemControls
                      move={moveSection}
                      remove={removeSection}
                      index={sectionIndex}
                      fieldsLength={sectionFields.length}
                      itemLabel="section"
                      className="flex items-center gap-2"
                      removeDisabled={sectionFields.length === 1}
                    />
                  }
                >
                  <UnifiedTextField
                    form={form}
                    name={`sections.${sectionIndex}.name`}
                    label="Section Name (Optional)"
                    placeholder="E.g., 'Main Course', 'Sauce', etc."
                    nullable={true}
                  />

                  <div className="grid min-w-0 gap-5 @2xl:grid-cols-2">
                    <div className="min-w-0">
                      <h4 className="mb-2 text-sm font-semibold">
                        Ingredients
                      </h4>
                      <IngredientFieldArray
                        form={form}
                        sectionIndex={sectionIndex}
                      />
                    </div>

                    <div className="min-w-0">
                      <h4 className="mb-2 text-sm font-semibold">
                        Instructions
                      </h4>
                      <InstructionFieldArray
                        form={form}
                        sectionIndex={sectionIndex}
                      />
                    </div>
                  </div>
                </Section>
              ))}

              <Row justify="center" className="mt-4">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    appendSection({
                      name: null,
                      ingredients: [],
                      instructions: [],
                    })
                  }
                >
                  <AddIcon className="mr-2 size-4" />
                  Add Section
                </Button>
              </Row>
            </Stack>
          </div>
          <aside
            aria-label="Recipe details"
            className="min-w-0 space-y-5 border-t border-border pt-4 @5xl:border-t-0 @5xl:border-l @5xl:pt-0 @5xl:pl-5"
          >
            <Section headingAs="h2" title="Recipe details" compact>
              <div className="space-y-3">
                <YieldServingsFields mode={mode} />
                {originalRange?.upper != null &&
                  draftServings === originalRange.lower && (
                    <Description size="xs">
                      The original yield serves {originalRange.lower}–
                      {originalRange.upper}. The serving count of{" "}
                      {draftServings} takes precedence. Clear Servings to use
                      the yield.
                    </Description>
                  )}
                {mode === "edit" && (
                  <PickerField
                    store="id"
                    form={form}
                    name="cookbookId"
                    label="Cookbook (Optional)"
                    placeholder="No cookbook"
                    entity="cookbook"
                    SearchProvider={CookbookSearch}
                    clearable
                  />
                )}
                <RecipeDefaultSubstituteField form={form} />
                <Controller
                  control={form.control}
                  name="tags"
                  render={({ field }) => (
                    <FormFieldGroup htmlFor={tagsId} label="Tags (Optional)">
                      <TagInput
                        id={tagsId}
                        value={field.value}
                        onChange={field.onChange}
                      />
                    </FormFieldGroup>
                  )}
                />
                <EntityPrimitiveFields
                  entity="recipe"
                  mode={mode}
                  section="main"
                  options={{
                    notes: {
                      placeholder:
                        "Headnote, do-ahead tips, serving suggestions…",
                      rows: 4,
                    },
                  }}
                />
              </div>
            </Section>
            {/* Photos: a first-class field. Kept always-mounted so scraped
              images still auto-import via autoImportUrl. */}
            <Section headingAs="h2" title="Photos">
              <PendingImageUpload
                onPendingChange={setImagesPending}
                entityKind="RECIPE"
                onImagesChange={handlePendingImagesChange}
                existingImages={
                  mode === "edit" && recipe
                    ? (fieldValueOf(recipe.fields.images) ?? []).map(
                        (image) => ({
                          id: image.id,
                          url: publicImageUrl(image) ?? "",
                          filename: image.filename,
                          key: image.key,
                        }),
                      )
                    : []
                }
                onExistingImagesRemove={handleRemovedImagesChange}
                autoImportUrl={scrapedImageUrl}
              />
            </Section>

            <Disclosure
              summary="Live preview"
              defaultOpen={wide}
              className="border-t border-border pt-3"
            >
              <RecipeLivePreview control={form.control} />
            </Disclosure>
          </aside>
        </div>
      </fieldset>

      <ConfirmDialog
        irreversible
        title="Replace current recipe contents?"
        description="Importing will replace the ingredients and instructions you've already entered with the imported recipe. This can't be undone."
        action="Replace"
        open={pendingImport !== null}
        onOpenChange={(open) => {
          if (!open) setPendingImport(null);
        }}
        onConfirm={() => {
          const run = pendingImport;
          setPendingImport(null);
          run?.();
        }}
      />
    </FormWrapper>
  );
};

function RecipeEditImpact({
  recipeId,
  proposedServings,
}: {
  recipeId: RecipeShortcode;
  proposedServings: RecipeServingBounds | null;
}) {
  const costing = useQuery({
    ...recipeOperations.explainCosting.queryOptions({ id: recipeId }),
    enabled: proposedServings != null,
  });
  const kcal = costing.data?.computed.totals.nutrition.kcal;
  const proposed =
    proposedServings && kcal?.status === "complete"
      ? {
          lower:
            kcal.lower / (proposedServings.upper ?? proposedServings.lower),
          upper: (kcal.upper ?? kcal.lower) / proposedServings.lower,
        }
      : null;
  return (
    <Stack gap="sm">
      <FoodEditImpactBanner
        subject={{ kind: "recipe", recipeId }}
        proposedKcalPerServing={proposed?.lower}
        proposedKcalPerServingUpper={
          proposed && proposed.upper > proposed.lower
            ? proposed.upper
            : undefined
        }
      />
      <FoodEditUndoBanner subject={{ kind: "recipe", recipeId }} />
    </Stack>
  );
}
