/**
 * Server-only exports of a client-entry page, stripped from the browser bundle
 * (the Next.js Pages Router does the same with getServerSideProps).
 *
 * A page.tsx that is its route's client entry ("use client" + clientEntry)
 * ships to the browser whole, yet may still export `loadData`, which runs only
 * on the server (src/runner/server.ts). Before bundling, Bun's transpiler drops
 * those exports and every import only they used, so server code (node:fs,
 * aiTool, ...) never reaches the browser. The server imports the untouched
 * source.
 */
export const SERVER_EXPORTS = ["loadData"];

// The transpiler compiles JSX but does not import an automatic JSX runtime,
// so JSX goes through the classic runtime with factories imported here.
const JSX_FACTORY = "__ucc_jsx__";
const JSX_FRAGMENT = "__ucc_fragment__";

/** True when the source declares one of SERVER_EXPORTS as an export. */
export function hasServerExports(code: string): boolean {
  return SERVER_EXPORTS.some((name) =>
    new RegExp(`\\bexport\\s+(?:async\\s+)?function\\s+${name}\\b|\\bexport\\s+(?:const|let|var)\\s+${name}\\b`).test(code),
  );
}

/**
 * The browser copy of a client-entry page: SERVER_EXPORTS and their exclusive
 * imports removed, types erased, JSX compiled. undefined when there is nothing
 * to strip (the source is bundled as is).
 */
export function stripServerExports(code: string): string | undefined {
  if (!hasServerExports(code)) return undefined;
  const transpiler = new Bun.Transpiler({
    loader: "tsx",
    exports: { eliminate: SERVER_EXPORTS },
    trimUnusedImports: true,
    tsconfig: { compilerOptions: { jsx: "react", jsxFactory: JSX_FACTORY, jsxFragmentFactory: JSX_FRAGMENT } },
  } as ConstructorParameters<typeof Bun.Transpiler>[0]);
  const out = transpiler.transformSync(code);
  return `import { createElement as ${JSX_FACTORY}, Fragment as ${JSX_FRAGMENT} } from "react";\n${out}`;
}
