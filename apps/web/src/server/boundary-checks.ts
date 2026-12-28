// Type-only parity checks between `#web/*` browser declaration stubs and their
// server implementations (checked by `tsconfig.server.json`).

type Check<Boundary, Implementation extends Boundary> = Implementation;

export type VerifiedServerBoundaryModules = {
  "#web/browser-operation-dispatch": Check<
    typeof import("#web/browser-operation-dispatch"),
    typeof import("~/server/operation-runtime/browser-operation-dispatch")
  >;
  "#web/entity-kernel-metadata-boundary": Check<
    typeof import("#web/entity-kernel-metadata-boundary"),
    typeof import("~/server/entity-kernel/metadata/read.boundary")
  >;
  "#web/entity-metadata-boundary": Check<
    typeof import("#web/entity-metadata-boundary"),
    typeof import("~/server/entity-metadata/read.boundary")
  >;
  "#web/guard-session-boundary": Check<
    typeof import("#web/guard-session-boundary"),
    typeof import("~/server/http/guard-session.boundary")
  >;
  "#web/source-release-boundary": Check<
    typeof import("#web/source-release-boundary"),
    typeof import("~/server/http/source-release.boundary")
  >;
};
