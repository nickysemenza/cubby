import { AUTHENTICATED_SHELL_READY } from "./browser-bootstrap";
import { entityApi } from "./entity-api";
import { SHORTCODE_BODY_PATTERN } from "@cubby/schemas/values/shortcode";
import {
  expect,
  type Locator,
  type Page,
  test,
  type TestInfo,
} from "@playwright/test";
import type { Faker } from "@faker-js/faker";
import { z } from "zod";

import {
  deterministicToken,
  FAKER_SEED_ANNOTATION,
  hashSeed,
} from "#web/tooling/factories/seed.ts";

import {
  NAVIGATION_ANNOTATION,
  NAVIGATION_PHASES_ANNOTATION,
} from "./navigation-timing";
import {
  dispatchesOperation,
  operationResult,
  type DispatchedOperation,
} from "./dispatch-wire";
import { deferredImport } from "./deferred-import";

/** A bulk verb: on the selection bar, or under its More menu past the first three. */
export async function clickBulkAction(page: Page, name: string) {
  const bar = page.locator("[data-bulk-action-bar]");
  const direct = bar.getByRole("button", { name, exact: true });
  if (await direct.isVisible()) {
    await direct.click();
    return;
  }
  await bar.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}

export async function chooseListView(page: Page, label: string) {
  await page.getByRole("button", { name: "Display", exact: true }).click();
  await page.getByRole("button", { name: / view: / }).click();
  await page
    .getByRole("menuitem", { name: `${label} view`, exact: true })
    .click();
}

/** A public shortcode body, for composing route and id patterns. */
export const SHORTCODE = SHORTCODE_BODY_PATTERN;

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A record name no other test can produce. A worker keeps one database for
 * every spec it runs, so which specs share it changes with the shard split; a
 * literal or faker-picked name then collides with another spec's record (a
 * strict-mode violation, or a count that includes a stranger's rows).
 *
 * The token is a pure function of the test's identity (project, title path,
 * repeat and retry index) and how many times this label was requested, so a
 * failing run's names reproduce on the next run.
 */
const uniqueNameCalls = new WeakMap<TestInfo, Map<string, number>>();
export function uniqueName(testInfo: TestInfo, label: string): string {
  const calls = uniqueNameCalls.get(testInfo) ?? new Map<string, number>();
  uniqueNameCalls.set(testInfo, calls);
  const call = calls.get(label) ?? 0;
  calls.set(label, call + 1);
  const token = deterministicToken(
    testInfo.project.name,
    ...testInfo.titlePath,
    testInfo.repeatEachIndex,
    testInfo.retry,
    label,
    call,
  );
  return `${label} ${token}`;
}

const fakerModule = await deferredImport(
  () => import("#web/tooling/factories/faker.ts"),
);

const testFakers = new WeakMap<TestInfo, Promise<Faker>>();
/**
 * The running test's seeded Faker, for filler fields no assertion reads. Seeded
 * from the test's title path, so it replays; one instance per test, so
 * successive draws differ. The seed is recorded as a `faker-seed` annotation,
 * which the HTML report shows beside a failure.
 */
export function e2eFaker(): Promise<Faker> {
  const info = test.info();
  const existing = testFakers.get(info);
  if (existing) return existing;
  const seed = hashSeed(info.project.name, ...info.titlePath);
  info.annotations.push({
    type: FAKER_SEED_ANNOTATION,
    description: String(seed),
  });
  const faker = fakerModule().then(({ fakerFromSeed }) => fakerFromSeed(seed));
  testFakers.set(info, faker);
  return faker;
}

/** Read an expense through the public API, for `expect.poll` after a UI write. */
export async function readExpense<Schema extends z.ZodType>(
  page: Page,
  id: string,
  schema: Schema,
): Promise<z.output<Schema>> {
  const response = await entityApi(page.request).get("expense", id, {});
  expect(
    response.ok(),
    `entity.detail expense ${id}: ${response.status()}${response.ok() ? "" : ` ${await response.text()}`}`,
  ).toBe(true);
  return schema.parse(await response.json());
}

/** The `get-session` status observed at a hydration failure, for attribution. */
async function observedSessionStatus(page: Page): Promise<number | "unknown"> {
  return await page.request
    .get("/api/auth/get-session")
    .then((response) => response.status())
    .catch(() => "unknown" as const);
}

/**
 * Wait until React has hydrated the authenticated application shell.
 *
 * The shell flips this explicit marker after the initial hydration render, so
 * it proves shell-level click handlers are attached without coupling the wait
 * to a route-specific control.
 *
 * Two distinct failure modes look alike from the outside (no shell, timeout)
 * but have different causes and need different messages: SSR can render the
 * unauthenticated shell (the session lookup itself failed or timed out — the
 * session cookie is stripped by design in `e2e-worker-runtime.ts`), or the
 * authenticated shell can render but never flip its hydrated marker (bundle
 * fetch/parse/execute starved on a busy main thread). Both messages carry the
 * URL and the `get-session` status observed at the moment of failure so a
 * flake is attributable without re-running under a trace.
 */
export async function waitForAppHydration(page: Page) {
  const signIn = page.getByRole("link", { name: "Sign In", exact: true });

  try {
    // Locator attachment uses increasing retry delays. Poll this explicit
    // readiness marker in the browser so a hydrated shell does not wait for
    // the next Node-side retry before the journey can interact with it.
    // A streamed section arrives in a hidden `S:` holder until React swaps it
    // in. The client can render the same section first, so wait for the holders
    // to go or label locators match both copies.
    const ready = await page.waitForFunction(
      (selector) =>
        document.querySelector(selector) !== null &&
        document.querySelector('div[hidden][id^="S:"]') === null,
      AUTHENTICATED_SHELL_READY,
      { polling: "raf", timeout: 15000 },
    );
    await ready.dispose();
  } catch {
    const sawSignIn = await signIn.isVisible().catch(() => false);
    const rateLimited =
      sawSignIn &&
      (await page
        .getByText("Too Many Requests", { exact: true })
        .isVisible()
        .catch(() => false));
    const sessionStatus = await observedSessionStatus(page);
    const detail = `at ${page.url()} (get-session: ${sessionStatus})`;
    throw new Error(
      sawSignIn
        ? `SSR rendered the unauthenticated shell ${detail}${rateLimited ? " (Too Many Requests)" : ""}`
        : `Shell not hydrated within budget ${detail}`,
    );
  }
}

/** Resolve the owning inline disclosure rather than a table popover. */
export async function inlineExplanation(page: Page, control: Locator) {
  const panelId = await control.getAttribute("aria-controls");
  expect(panelId).toBeTruthy();
  return page.locator(`[id="${panelId}"]`);
}

/**
 * The record or Settings section with this id (or declared title), unfolded
 * and scrolled into view. An empty section is not on a record page; its Add
 * command is in More.
 */
export async function showDetailSection(
  page: Page,
  target: string | { title: string },
) {
  const section = page
    .locator(
      typeof target === "string"
        ? `[id="${target}"][data-detail-section]`
        : `[data-detail-section][data-section-title="${target.title}"]`,
    )
    .first();
  const attached = await section
    .waitFor({ state: "attached", timeout: 15_000 })
    .then(() => true)
    .catch(() => false);
  // A record page mounts some sections of other tabs `hidden` and leaves the
  // rest out until their tab opens. Later tabs are named only in More.
  if (!attached || (await section.getAttribute("hidden")) !== null) {
    const id =
      typeof target === "string"
        ? target
        : attached
          ? await section.getAttribute("id")
          : null;
    const tab = page.locator(`[data-record-tab="${id}"]`).first();
    if (id !== null && (await tab.count()) > 0) await tab.click();
    else {
      const title =
        typeof target === "string"
          ? attached
            ? await section.getAttribute("data-section-title")
            : null
          : target.title;
      await page.locator("[data-page-more]").first().click();
      const all = page.getByRole("menuitem", {
        name: "All sections",
        exact: true,
      });
      await expect(all).toBeVisible();
      const named = page.getByRole("menuitem", {
        name: title ?? "",
        exact: true,
      });
      await (title !== null && (await named.count()) > 0 ? named : all).click();
    }
    await expect(section).toBeAttached();
    await expect(section).not.toHaveAttribute("hidden");
  }
  // A section still waiting on its batched count is busy until it resolves.
  await expect(section).not.toHaveAttribute("aria-busy", "true");
  // A folded section's title opens it.
  const folded = section.locator(
    '[data-slot="section-frame-heading"] > :is(h2, h3) > button[aria-expanded="false"]',
  );
  if ((await folded.count()) > 0) await folded.first().click();
  await section.scrollIntoViewIfNeeded();
  await expect(section).toBeVisible();
  return section;
}

/** Explicitly enter the contextual record overflow before using a secondary action. */
export async function openDetailActions(page: Page) {
  const panel = page.getByRole("dialog", { name: "More actions", exact: true });
  if (!(await panel.isVisible())) {
    await page
      .getByRole("button", { name: "More actions", exact: true })
      .click();
  }
  await expect(panel).toBeVisible();
  return panel;
}

export async function gotoDetailActions(
  page: Page,
  path: string,
  ready?: Locator,
) {
  await gotoAuthenticatedPage(
    page,
    path,
    page.getByRole("button", { name: "More actions", exact: true }),
  );
  await openDetailActions(page);
  if (ready) await expect(ready).toBeVisible();
}

export async function gotoAuthenticatedPage(
  page: Page,
  path: string,
  ready?: Locator,
) {
  await timedNavigation(page, async () => {
    await page.goto(path, { waitUntil: "domcontentloaded" });
    await waitForAppHydration(page);
  });
  if (ready)
    await expect(ready)
      .toBeVisible({ timeout: 15000 })
      .catch(async (error: Error) => {
        throw new Error(
          `${error.message}\n${JSON.stringify({ path: new URL(page.url()).pathname, headings: await page.getByRole("heading").allTextContents() })}`,
        );
      });
}

async function timedNavigation(page: Page, step: () => Promise<void>) {
  const started = performance.now();
  await step();
  test.info().annotations.push({
    type: NAVIGATION_ANNOTATION,
    description: String(Math.round(performance.now() - started)),
  });
  const phases = await page.evaluate(() => {
    const [entry] = performance.getEntriesByType("navigation");
    if (!(entry instanceof PerformanceNavigationTiming)) return null;
    return [
      entry.responseStart,
      entry.responseEnd,
      entry.domContentLoadedEventEnd,
      performance.now(),
    ].map(Math.round);
  });
  if (phases)
    test.info().annotations.push({
      type: NAVIGATION_PHASES_ANNOTATION,
      description: phases.join(","),
    });
}

/**
 * The app shell may contain deliberately scrollable workbenches, but a route
 * must never widen the document itself. Keep this assertion shared so every
 * entity-list viewport test measures the same boundary.
 */
export async function expectViewportBounded(page: Page) {
  await expect(async () => {
    const measurement = await page.evaluate(() => {
      const viewportWidth = window.innerWidth;
      const documentWidth = document.documentElement.scrollWidth;
      const bodyMargin = getComputedStyle(document.body).margin;
      const offenders = Array.from(document.querySelectorAll<HTMLElement>("*"))
        .map((element) => {
          const rect = element.getBoundingClientRect();
          return {
            tag: element.tagName.toLocaleLowerCase(),
            ariaLabel: element.getAttribute("aria-label"),
            className: element.className.toString().slice(0, 160),
            // Unrounded: a fractional overhang (right 402.4 in a 402px
            // viewport) still widens scrollWidth to 403, and rounding hid it.
            left: rect.left,
            right: rect.right,
            width: rect.width,
            scrollWidth: element.scrollWidth,
          };
        })
        .filter(
          ({ left, right, scrollWidth, width }) =>
            right > viewportWidth ||
            left < 0 ||
            scrollWidth > Math.max(Math.ceil(width), viewportWidth),
        )
        .sort((a, b) => b.right - viewportWidth - (a.right - viewportWidth))
        .slice(0, 5);
      return {
        styled: bodyMargin === "0px",
        bodyMargin,
        bounded: documentWidth <= viewportWidth,
        documentWidth,
        viewportWidth,
        offenders,
      };
    });
    expect(measurement, JSON.stringify(measurement, null, 2)).toMatchObject({
      styled: true,
      bounded: true,
    });
  }).toPass({ timeout: 15000 });
}

/**
 * Open a row's cell explanation. The explanation rail mounts only in the
 * hovered cell of the active row, so hovering the row's centre reveals
 * whichever column happens to sit there; this hovers each cell until the
 * named control mounts. It then clicks the control the way the spill-over
 * copy does: over clipped text the real rail is click-through in place and
 * its copy forwards the click with `control.click()`.
 */
export async function openCellExplanation(row: Locator, name: string | RegExp) {
  const button = row
    .getByRole("button", { name, exact: typeof name === "string" })
    .first();
  await expect(async () => {
    for (const cell of await row.getByRole("cell").all()) {
      if ((await button.count()) > 0) break;
      await cell.hover();
    }
    await expect(button).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 15000 });
  await button.dispatchEvent("click");
}

export async function reloadAuthenticatedPage(page: Page, ready?: Locator) {
  await timedNavigation(page, async () => {
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForAppHydration(page);
  });
  if (ready) await expect(ready).toBeVisible({ timeout: 15000 });
}

/**
 * Wait for React to hydrate a form after SSR.
 *
 * The submit control is route-owned readiness: it proves the form has rendered
 * and React can receive the next interaction without waiting for unrelated
 * background requests to settle.
 */
export async function waitForFormHydration(page: Page) {
  await waitForAppHydration(page);
  await expect(
    // Row reorder buttons ("Move section 1 up") and secondary "Save as variant"
    // actions are not primary form submit controls.
    page.getByRole("button", {
      name: /^(Create|Save|Move)(?!.*\s(up|down|as variant)$)(\s|$)/,
    }),
  ).toBeVisible({ timeout: 15000 });
}

/**
 * Open an EntityPicker, type in its single combobox input, and select a result.
 *
 * Uses Playwright's `toPass` retry to handle the SSR-hydration race:
 * keeps clicking the combobox until `aria-expanded` becomes "true",
 * which means React's onClick handler has fired and set the open state.
 */
export async function selectComboboxItem(
  page: Page,
  combobox: Locator,
  itemName: string,
  typedSearch?: { query: string; code: string },
) {
  await expect(combobox).toBeVisible({ timeout: 10000 });

  // Retry click until React's state update sets aria-expanded="true"
  await expect(async () => {
    await combobox.click();
    await expect(combobox).toHaveAttribute("aria-expanded", "true");
  }).toPass({ timeout: 5000 });

  const matchesTypedQuery = (item: DispatchedOperation) =>
    searchInput.safeParse(item.input).data?.query === typedSearch?.query;
  const typedResult = typedSearch
    ? page.waitForResponse((response) =>
        dispatchesOperation(
          response.request(),
          "search.find",
          matchesTypedQuery,
        ),
      )
    : null;
  await combobox.fill(typedSearch?.query ?? itemName);
  let optionLabel = itemName;
  if (typedResult) {
    const response = await typedResult;
    expect(response.ok(), await response.text()).toBe(true);
    const hits = await operationResult(
      response,
      "search.find",
      z.array(z.object({ id: z.string(), title: z.string() })),
      matchesTypedQuery,
    );
    const matched = hits.find((hit) => hit.id === typedSearch?.code);
    if (!matched)
      throw new Error(
        "Reviewed purchase was absent from the typed search response",
      );
    optionLabel = matched.title;
  }

  // Typed search labels come from SearchDocument and can format dates
  // differently from blank-list labels. Bind the label to the reviewed code
  // in the actual response; codes remain searchable metadata in this picker.
  // An option's accessible name includes its label and description, so match
  // the label text exactly (excluding another record whose name merely starts
  // with itemName) and anchor the name to its start (excluding the "Create new
  // <label>: <itemName>" item the popup shows while the debounced search is
  // loading — clicking it opens the quick-create dialog and wedges the form
  // behind aria-hidden).
  const option = page
    .getByRole("option", { name: new RegExp(`^${escapeRegExp(optionLabel)}`) })
    .filter({ has: page.getByText(optionLabel, { exact: true }) });
  await expect(option)
    .toBeVisible({ timeout: 10000 })
    .catch(async (error: Error) => {
      throw new Error(
        `${error.message}\n${JSON.stringify({ path: new URL(page.url()).pathname, query: await combobox.inputValue(), options: await page.getByRole("option").allTextContents() })}`,
      );
    });

  // Click, then verify the selection actually registered (popup closed). The
  // option's onClick is a React handler — a click can silently no-op if the
  // list re-renders mid-click (debounced search swaps the option nodes).
  await expect(async () => {
    await option.click();
    await expect(combobox).toHaveAttribute("aria-expanded", "false", {
      timeout: 1000,
    });
  }).toPass({ timeout: 10000 });
}

/**
 * Pick `optionLabel` from a choose-mode `Picker` (no search input) — the
 * replacement for Playwright's native-only `selectOption`. `picker` is the
 * field's trigger, e.g. `page.getByRole("combobox", { name: "Rows per page" })`.
 * The picker shows the chosen label, not the stored value, so assert with
 * `toHaveText(label)` rather than `toHaveValue(value)`.
 */
export async function chooseOption(
  page: Page,
  picker: Locator,
  optionLabel: string,
) {
  await expect(picker).toBeEnabled({ timeout: 10000 });
  await expect(async () => {
    if ((await picker.getAttribute("aria-expanded")) !== "true")
      await picker.click();
    await expect(picker).toHaveAttribute("aria-expanded", "true", {
      timeout: 1000,
    });
  }).toPass({ timeout: 5000 });
  const option = page
    .getByRole("option", { name: new RegExp(`^${escapeRegExp(optionLabel)}`) })
    .filter({ has: page.getByText(optionLabel, { exact: true }) });
  await expect(async () => {
    await option.click();
    await expect(picker).toHaveAttribute("aria-expanded", "false", {
      timeout: 1000,
    });
  }).toPass({ timeout: 10000 });
}

export async function fillInput(
  page: Page,
  placeholder: string,
  value: string,
) {
  const input = page.getByPlaceholder(placeholder);
  await expect(input).toBeVisible();
  await expect(input).toBeEnabled();
  await input.fill(value);
  await input.blur();
}

/**
 * Locate the inline cell editor's input.
 *
 * `EditableCell`'s editor is portaled to <body> via `CellEditorOverlay`, so it
 * is NOT under the row it edits. Scope by the overlay's stable `data-slot`
 * instead of `input:focus` — the editor's `autoFocus` is a race (the trigger
 * can keep focus after the opening click, and the input is briefly
 * `disabled={isPending}` during a commit), so `input:focus` intermittently
 * matches nothing and hangs `.fill()` for the full test timeout. Only one
 * editor overlay is mounted at a time (`edit.isEditing`), so no row scoping is
 * needed.
 */
function cellEditorInput(page: Page): Locator {
  return page.locator('[data-slot="cell-editor-overlay"] input');
}

/**
 * Edit a LIST table's inline cell: open the exact row's editor and commit
 * `value`, as ONE retried unit.
 *
 * Two separate races sit between "double-click the trigger" and "type into the
 * editor", and both look identical from the outside — the overlay is simply not
 * there:
 *
 * 1. The double-click is swallowed. While a list table swaps query keys
 *    (filter/sort/page-size change, or the table state settling right after
 *    mount) it shows the previous rows behind an `inert` body — RTable's
 *    "placeholder rows for a query being replaced are not interactive" curtain.
 *    A real click inside an `inert` subtree fires NO event, and
 *    `elementFromPoint` there returns `<body>` rather than the button, so
 *    Playwright (1.62 has no `inert` awareness anywhere in its actionability
 *    checks) sees an intercepted hit target and retries — but its hit-target
 *    check and its event dispatch are not atomic. If the curtain drops between
 *    the two, the clicks land in the void and the call reports success.
 * 2. The editor opens and then goes away before it can be filled. Observed in
 *    CI on the project rename: `openCellEditor` saw the overlay, and the very
 *    next assertion found no overlay for a full 15s, with the row and its "Edit
 *    value" trigger still mounted. Not yet reproduced in a real browser — an
 *    open editor survives a same-key refetch, a full `invalidateQueries()`, and
 *    a forced column-definition rebuild — so the trigger for it is still open.
 *
 * Opening and filling as one retried unit covers both: whatever removed the
 * editor, the next attempt reopens it against a settled table. The adapter
 * clicks the trigger atomically so retries handle transient table refreshes.
 * Retrying is safe because nothing is written until the closing
 * `press("Enter")` — an attempt that dies earlier leaves no partial edit, and
 * a repeated identical value is a no-op commit.
 *
 * Detail pages need none of this: they have no transition curtain, so a plain
 * click opens the editor.
 */
const searchInput = z.object({ query: z.string() });

export async function editListCell(
  page: Page,
  trigger: Locator,
  value: string,
) {
  await expect(async () => {
    await trigger.click();
    const input = cellEditorInput(page);
    await expect(input).toBeVisible({ timeout: 2_000 });
    await expect(input).toBeEnabled({ timeout: 2_000 });
    // Bound actions too: if a table refresh detaches the editor after the
    // assertions, Playwright's default action timeout would consume the whole
    // outer retry budget and prevent the promised reopen attempt.
    await input.fill(value, { timeout: 2_000 });
    await input.press("Enter", { timeout: 2_000 });
    await expect(input).toHaveCount(0, { timeout: 10_000 });
  }).toPass({ timeout: 30_000 });
}

/**
 * Open the global command palette via the header "Search" trigger and return
 * its dialog.
 *
 * `exact: true` is load-bearing: a non-exact name is a substring match, and the
 * ProblemsBadge renders an "N missing a search embedding — Click to view" link
 * (role=button) whenever a freshly-created entity hasn't been embedded yet —
 * that "search" substring collides with the trigger and trips strict mode
 * intermittently. This was the shard-2 command-palette flake.
 *
 * The overlay-count wait is secondary hardening: a dialog that just closed
 * (e.g. a quick-add form) keeps its Base UI backdrop (`data-slot="dialog-overlay"`,
 * `fixed inset-0 z-50`) mounted for its ~100ms fade-out, and that backdrop can
 * intercept pointer events over the trigger while `expect(dialog).not.toBeVisible()`
 * (which only checks the dialog *panel*) has already passed.
 */
export async function openCommandPalette(page: Page): Promise<Locator> {
  await expect(page.locator('[data-slot="dialog-overlay"]')).toHaveCount(0);
  await waitForAppHydration(page);
  const trigger = page.getByRole("button", { name: "Search", exact: true });
  await expect(trigger).toBeEnabled();
  await trigger.click();
  const palette = page.getByRole("dialog");
  await expect(palette).toBeVisible({ timeout: 10000 });
  return palette;
}

/**
 * Find a just-created record through the global command palette and land on
 * its detail page. List create dialogs do not navigate to the new record (the
 * dialog just closes and the list refreshes in place — see
 * `EntityEditDialog`), so this is the addressable way back to a detail URL
 * without depending on list sort order, pagination, or the active list view.
 */
async function findViaCommandPalette(page: Page, query: string, name: string) {
  const palette = await openCommandPalette(page);
  await palette.getByPlaceholder("Search, go, or add\u2026").fill(query);
  const result = palette
    .locator("div.truncate.text-sm", { hasText: name })
    .first();
  await expect(result).toBeVisible({ timeout: 10000 });
  await result.click();
}

/**
 * Products are created in the list's dialog (`?create=true`, see
 * `CreateDialogAction`) — the `/products/new` page is gone. The dialog closes
 * on success without navigating, so the new product is reached through the
 * command palette.
 */
export async function createProduct(
  page: Page,
  name: string,
  opts: { brandName?: string } = {},
) {
  await page.goto(
    `/products?create=true&searchQuery=${encodeURIComponent(name)}`,
  );
  await waitForFormHydration(page);
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox", { name: "Name", exact: true }).fill(name);
  if (opts.brandName !== undefined) {
    await dialog
      .getByRole("textbox", { name: "Manufacturer", exact: true })
      .fill(opts.brandName);
  }
  await dialog.getByRole("button", { name: /^Create$/ }).click();
  await expect(dialog).not.toBeVisible({ timeout: 15000 });
  await openProductFromPalette(page, name);
  await expect(
    page.getByRole("heading", { name: "Identity", exact: true }),
  ).toBeVisible();
}

/** Reach a product's detail page by name and assert its URL and heading. */
export async function openProductFromPalette(page: Page, name: string) {
  await findViaCommandPalette(page, `products:${name}`, name);
  await expect(page).toHaveURL(new RegExp(`/products/PRD-${SHORTCODE}`), {
    timeout: 15000,
  });
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible({
    timeout: 10000,
  });
}

/** The two `inspectFeed` fields a mutation leaves a trace in. */
const calendarFeedTrace = z.object({
  snapshot: z.object({ revision: z.number() }).nullable(),
  dirty: z.object({ reason: z.string() }).nullable(),
});
/** Reads calendar.inspectFeed through the browser operation transport. */
type CalendarFeedInspector = () => Promise<object | null>;

/**
 * The feed revision once nothing is pending, to pass as `before` to
 * {@link expectCalendarFeedDirtied}. Waiting for the pending mark to clear
 * matters on a fresh durable object: its constructor marks `initialize`, and
 * that first publish must not be mistaken for the mutation under test.
 */
export async function settledCalendarFeedRevision(
  inspect: CalendarFeedInspector,
): Promise<number> {
  let revision = 0;
  await expect
    .poll(
      async () => {
        const parsed = calendarFeedTrace.safeParse(await inspect());
        if (!parsed.success) return "unreadable";
        revision = parsed.data.snapshot?.revision ?? 0;
        return parsed.data.dirty
          ? `pending: ${parsed.data.dirty.reason}`
          : "settled";
      },
      { message: "calendar feed never settled before the test began" },
    )
    .toBe("settled");
  return revision;
}

/**
 * A mutation marks the feed dirty with `reason`, and the durable object's
 * alarm republishes about two seconds later, which clears that mark. Polling
 * for the mark alone raced the alarm on a slow runner (2026-09-21: the poll
 * began after two more requests and only ever saw `dirty: null`), so accept
 * either state: the pending mark, or a snapshot revision past `before` — the
 * trace the refresh leaves behind. CI runs one worker, so with a settled
 * `before` a revision bump is this test's own mutation; locally a parallel
 * spec can bump it too, which can only make the check pass early, never fail.
 */
export async function expectCalendarFeedDirtied(
  inspect: CalendarFeedInspector,
  reason: string,
  before: number,
) {
  await expect
    .poll(async () => {
      const parsed = calendarFeedTrace.safeParse(await inspect());
      if (!parsed.success) return "unreadable";
      const { dirty, snapshot } = parsed.data;
      if (dirty?.reason === reason) return "dirty";
      if ((snapshot?.revision ?? 0) > before) return "published";
      return dirty ? `dirty: ${dirty.reason}` : "clean";
    })
    .toMatch(/^(dirty|published)$/);
}

/**
 * Dismisses every open popover. A filter editor opened from the Filters
 * menu sits inside the menu's popover, so one Escape can leave the menu open.
 * Focus leaves first: Escape on a focused clearable picker clears its value.
 */
export async function closePopovers(page: Page) {
  const popovers = page.locator('[data-slot="popover-content"]');
  await expect(async () => {
    await page.evaluate(() => {
      const focused = document.activeElement;
      if (focused instanceof HTMLElement) focused.blur();
    });
    if ((await popovers.count()) > 0) await page.keyboard.press("Escape");
    await expect(popovers).toHaveCount(0, { timeout: 500 });
  }).toPass({ timeout: 5000 });
}

/** Opens a record's whole-record editor from the header Edit command. */
export async function openWholeRecordEditor(page: Page) {
  await page.locator('[data-record-commands] [aria-keyshortcuts="E"]').click();
}
