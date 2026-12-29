// Type-only parity checks between `#web/*` browser declaration stubs and their
// server implementations (checked by `tsconfig.server.json`).
// Under `skipLibCheck`, a broken import inside a hand-written `.d.ts` degrades
// to `any` (including inside nested return shapes like `Promise<any[]>`). Exact
// type-identity parity enforced via constraint rejects both `any` degradation
// and signature drift in either direction.

type Same<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

type Parity<Boundary, Implementation extends Boundary> = {
  [K in keyof Boundary]: Same<Boundary[K], Implementation[K]>;
};

type Check<
  Boundary,
  Implementation extends Boundary,
  _Parity extends Record<keyof Boundary, true>,
> = Implementation;

type BrowserOperationDispatchBoundary =
  typeof import("#web/browser-operation-dispatch");
type BrowserOperationDispatchImpl =
  typeof import("~/server/operation-runtime/browser-operation-dispatch");

type EntityKernelMetadataBoundary =
  typeof import("#web/entity-kernel-metadata-boundary");
type EntityKernelMetadataImpl =
  typeof import("~/server/entity-kernel/metadata/read.boundary");

type EntityMetadataBoundary = typeof import("#web/entity-metadata-boundary");
type EntityMetadataImpl =
  typeof import("~/server/entity-metadata/read.boundary");

type GuardSessionBoundary = typeof import("#web/guard-session-boundary");
type GuardSessionImpl = typeof import("~/server/http/guard-session.boundary");

type RequestTracingBoundary = typeof import("#web/request-tracing-middleware");
type RequestTracingImpl =
  typeof import("~/server/operation-runtime/middleware/tracing");

type SourceReleaseBoundary = typeof import("#web/source-release-boundary");
type SourceReleaseImpl = typeof import("~/server/http/source-release.boundary");

type YearInReviewBoundary = typeof import("#web/year-in-review-boundary");
type YearInReviewImpl = typeof import("~/server/http/year-in-review.boundary");

export type VerifiedServerBoundaryModules = {
  "#web/browser-operation-dispatch": Check<
    BrowserOperationDispatchBoundary,
    BrowserOperationDispatchImpl,
    Parity<BrowserOperationDispatchBoundary, BrowserOperationDispatchImpl>
  >;
  "#web/entity-kernel-metadata-boundary": Check<
    EntityKernelMetadataBoundary,
    EntityKernelMetadataImpl,
    Parity<EntityKernelMetadataBoundary, EntityKernelMetadataImpl>
  >;
  "#web/entity-metadata-boundary": Check<
    EntityMetadataBoundary,
    EntityMetadataImpl,
    Parity<EntityMetadataBoundary, EntityMetadataImpl>
  >;
  "#web/guard-session-boundary": Check<
    GuardSessionBoundary,
    GuardSessionImpl,
    Parity<GuardSessionBoundary, GuardSessionImpl>
  >;
  "#web/request-tracing-middleware": Check<
    RequestTracingBoundary,
    RequestTracingImpl,
    Parity<RequestTracingBoundary, RequestTracingImpl>
  >;
  "#web/source-release-boundary": Check<
    SourceReleaseBoundary,
    SourceReleaseImpl,
    Parity<SourceReleaseBoundary, SourceReleaseImpl>
  >;
  "#web/year-in-review-boundary": Check<
    YearInReviewBoundary,
    YearInReviewImpl,
    Parity<YearInReviewBoundary, YearInReviewImpl>
  >;
};
