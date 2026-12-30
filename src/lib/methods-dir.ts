import { join } from "node:path";
import { useCodeCliDir } from "./state-paths";

/** INFO: ~/.use-code-cli/methods, created by `use-code-cli methods --init`. */
export function methodsDir(): string {
  return join(useCodeCliDir(), "methods");
}

/** INFO: The package's src/ folder, which holds SKILL.mdx and references/. */
export function skillSourceDir(): string {
  // REASON: src/lib, dist/lib and the bundled dist/runner are all two levels below the package root.
  return join(import.meta.dir, "../../src");
}
