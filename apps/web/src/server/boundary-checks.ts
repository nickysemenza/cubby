// Type-only parity checks between `#web/*` browser declaration stubs and their
// server implementations (checked by `tsconfig.server.json`).

type IsAny<T> = 0 extends 1 & T ? true : false;

// Under `skipLibCheck`, a broken import inside a hand-written `.d.ts` degrades
// to `any` instead of reporting an error. Reject `any` in parameter and return
// positions and assert bidirectional assignability so stub drift fails here.
type RejectAnySignature<T> =
  IsAny<T> extends true
    ? never
    : T extends (...args: infer Args) => infer Return
      ? [true] extends [
          | { [K in keyof Args]: IsAny<Args[K]> }[number]
          | IsAny<Return>
          | IsAny<Awaited<Return>>,
        ]
        ? never
        : T
      : T;

type Check<
  Boundary extends { [K in keyof Boundary]: RejectAnySignature<Boundary[K]> },
  Implementation extends Boundary,
> = Boundary extends Implementation ? Implementation : never;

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
