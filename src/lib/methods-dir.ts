import { join } from "node:path";
import { appRoot, isCompiled } from "./app-root";
import { useCodeCliDir } from "./state-paths";

/** INFO: ~/.use-code-cli/methods, created by `use-code-cli methods --init`. */
export function methodsDir(): string {
  return join(useCodeCliDir(), "methods");
}

/** INFO: The folder that holds SKILL.mdx and references/: src/, or the embedded skill/ that tools/build-exe.ts makes. */
export function skillSourceDir(): string {
  return join(appRoot(), isCompiled() ? "skill" : "src");
}
