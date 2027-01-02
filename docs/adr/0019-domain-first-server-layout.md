# ADR 0019: Domain-first server layout

Status: Accepted; implemented.

Server code used to be grouped by technical layer — `server/repo/` (~650
files), `server/services/`, `server/operations/` — with one entity's code
spread across all three and a long tail of top-level files. Finding everything
that touches one entity meant name-prefix searches that also matched
neighbours (`product` vs `product-category`). The web client split the same
domains between `src/app/` and `src/features/` under different names.

## Decision

Start in `apps/web/src/domains/<name>/`. A domain owns the code for a
product concept or workflow. Include only the parts it uses.

- **Domain code.** Put screens, lazy plugins and renderers in `ui/`.
  Put operations, services, policies and repositories in `server/`. Put
  browser-safe values and `*.contract.ts` files at the domain root.
  For example, shipment owns both shipment and Parcel operations. A
  server-only workflow such as purchase import has no UI directory.
- **Contracts.** The generator discovers declarations directly under
  `src/domains/<name>/` and `src/contracts/`. The latter holds platform
  contracts, including generic entity operations. The full catalog supports
  MCP inspection and wire tests. Handlers and plugins load on demand.
  Shared wire schemas stay in `packages/schemas`.
- **Workflows.** Keep the generic Run lifecycle in `domains/run/server/`.
  Each purpose stays with its owner and registers through the
  `workflows/runs/run-purposes.ts` composition root.
- **Generic capabilities.** Entity-agnostic capabilities live in
  `apps/web/src/server/generic/<capability>/` (merge, removal, relatedness,
  data-quality, problems, entity-report, entity-graph, embedding, search,
  collection, work-queue, field-explanation, suggestions, assessment,
  audit-log, activity, inheritance, entity-links, entity-timeline, shortcode,
  list, integrity).
- **Platform.** Keep shared infrastructure in `apps/web/src/server/`.
  That includes the Worker entry points in `worker/`, HTTP and MCP adapters,
  database access, observability and the operation runtime.
- **Roles by path segment.** Inside a domain’s `server/` or a generic capability the role is
  `repo`, `service`, or `operations`: a `<role>.ts` file (`repo.ts`,
  `service.ts`, `operations.server.ts`) when the role holds one module, a
  `<role>/` folder keeping the original file names when it holds more. Entity
  and capability folders contain only role entries, feature domains
  included. Tests sit beside their file.
  The loader discovers `operations.server.ts` and `operations/*.server.ts`.
- **Pure policy.** A domain may keep a `policy/` folder beside `repo/`. Policy
  takes typed plain data and returns decisions without a database handle,
  network, locks or an implicit clock. Repository code loads its inputs and
  applies its output. Table imports used only for row types are erased.
- **Layer direction.** Fallow checks resolved imports against the zones and
  rules in [`fallow.config.ts`](../../fallow.config.ts). Domain imports flow from
  `operations` to `service` to `repo` to `db`, even across domains. HTTP, Worker, workflow
  and operation-handler entry points compose domain services. MCP and the
  rest of server core consume domain behavior through composition roots.
  `ai/repo/` ranks as `repo`.
  `repo` never imports `ai/` except `ai/repo/` and `ai/policy/`: the model-free
  declarations (feature identities, prompt builders, field-suggest rules,
  catalog field rows and the AI refresh manifest) that repos read to stamp
  and check decision provenance. `ai/policy/` imports only itself and
  packages, types included, so no repo reaches model code. `repo` never
  value-imports `http/`:
  a repo that runs kernel commands takes a db-bound `KernelServicesFor`
  factory (`entity-kernel/adapter.ts`) from its caller and binds it to its own
  transaction. A service value-imports nothing from `db/` but
  `db/freshness/`, and never imports `db/helpers` or a `db/*schema*` file,
  even for types; it reaches tables through a repo, and computed SQL lives
  in `db/computed/`. Other platform code and `generic/*` never import a
  domain's `service` or `operations`; where they need domain behavior, the
  caller passes it in as an argument (for example `classifyLineRole`,
  `resolveReversal`, `compareVariants`), and the server keeps no
  module-level registries. The timeline runtime passes its entity reader to
  the shared and custom timeline implementations; repository modules do not
  load the kernel runtime. On the client, `ui/` imports neither
  `entity/` nor domain UI. Generic entity code cannot import domain UI.
- **Client.** `src/entity/` is
  the generic entity platform (including `display/`, `fields/`, `model/`,
  `problems/`, `hooks/`, the entity-aware `table/`, `picker/`, `navigation/`,
  `preview/`, and `suggestions/`, and the developer screens in `platform/`);
  `src/ui/` is the entity-free kit. Per-entity slot fills (list columns,
  actions, renderers, custom page sections) live in their `domains/<domain>/ui/`
  folder; `domains/registry.tsx` composes them into the registry typed in
  `entity/feature-registry.ts`, and `installFeatures()` runs from the
  code-split `_authenticated` layout, the home route, and the command menu so
  the tables stay out of the Worker's first-request chunk. Each domain keeps its server code out of the client bundle.
- **Lazy imports and cycles.** Use static imports by default. The allowed
  lazy loaders and their targets live in
  [the dynamic import rule](../../tools/oxlint/cubby/rules/no-arbitrary-dynamic-import.ts).
  Extract shared leaf modules to break cycles. Fallow checks static cycles
  across the workspace and allows the three Drizzle foreign-key cycles listed
  in its configuration.
- **Naming and shape guards.** Under `apps/web/{src,tests,generator}`, TS/TSX
  files and all folders are kebab-case,
  except TanStack route files (their `$param` names are URL contract). No
  `index.ts` or `index.tsx` re-export barrels under `apps/web/src`
  (`cubby/no-barrel-reexport`). Naming and responsibility placement remain review
  concerns. The cross-repository simplification retires source-layout tests and
  file-count ceilings: coherent ownership and deleted duplication matter more
  than mechanically splitting files or folders to meet a number.
- Generated entity rosters contain data only; runtime predicates depend on the roster without a generated re-export.
- `~/` stays the only import alias.

## Consequences

- Moving a `createServerFn` declaration can change its server function ID.
  Verify callers against the same build after moving a module.
- Use `git log --follow` for history across moves. The original server
  restructure is recorded in `.git-blame-ignore-revs`.
- Remaining burn-down work (oversized files, remaining barrels) is tracked in
  [GitHub Issues](https://github.com/nickysemenza/cubby/issues?q=is%3Aissue%20is%3Aopen%20label%3Aarea%3Atooling).
