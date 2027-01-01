import { join } from "node:path";

/** INFO: The virtual folder that holds the embedded files of a compiled executable. */
const EXECUTABLE_ROOT = "/$bunfs/root";

/** INFO: True in the single executable that `bun run build:exe` makes, and false in a repo or dist/ install. */
export function isCompiled(): boolean {
  return Bun.isStandaloneExecutable;
}

/**
 * INFO: Names the contents of the compiled executable. tools/build-exe.ts replaces the variable with the id.
 * It is only for code that runs when isCompiled() is true.
 */
export function buildId(): string {
  return process.env.USE_CODE_CLI_BUILD_ID ?? "unknown";
}

/** INFO: The package root, which holds public/ and DESIGN.md. In the executable it holds the embedded copies. */
export function appRoot(compiled = isCompiled()): string {
  // REASON: src/lib, dist/lib and the bundled dist/runner/cli.js are all two levels below the package root. In the
  // executable every module reports the same folder, so a relative path would leave the embedded files.
  return compiled ? EXECUTABLE_ROOT : join(import.meta.dir, "..", "..");
}

/**
 * INFO: The folder that holds web/, lib/, runner/ and scripts/: src/ or dist/, whichever is running.
 * In the executable it exists only as the prefix of the paths in the module list (src/lib/server/module-loader.ts).
 */
export function codeRoot(compiled = isCompiled()): string {
  return compiled ? join(EXECUTABLE_ROOT, "dist") : join(import.meta.dir, "..");
}

/** INFO: A file that the client build writes to public/dist. */
export function clientDistFile(name: string): string {
  return join(appRoot(), "public", "dist", name);
}
