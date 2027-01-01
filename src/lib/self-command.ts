import { existsSync } from "node:fs";
import { join } from "node:path";
import { codeRoot, isCompiled } from "./app-root";

/** INFO: The programs that use-code-cli starts as separate processes, with their script below codeRoot(). */
const SELF_SCRIPTS = {
  server: "runner/server",
  "pty-host": "scripts/pty-host",
  "send-hold-host": "scripts/send-hold-host",
} as const;

export type SelfProgram = keyof typeof SELF_SCRIPTS;

interface SelfCommandOptions {
  compiled?: boolean;
  root?: string;
  exists?: (path: string) => boolean;
}

/**
 * INFO: The command line that starts one of our own programs in a new process.
 * A repo or dist/ install runs its script with Bun. The compiled executable has no script files, so it starts itself
 * with a hidden subcommand such as `__pty-host` (src/runner/exe.ts).
 */
export function selfCommand(program: SelfProgram, args: string[] = [], options: SelfCommandOptions = {}): string[] {
  const { compiled = isCompiled(), root = codeRoot(), exists = existsSync } = options;
  if (compiled) return [process.execPath, `__${program}`, ...args];
  const script = join(root, SELF_SCRIPTS[program]);
  return [process.execPath, exists(`${script}.ts`) ? `${script}.ts` : `${script}.js`, ...args];
}

/** INFO: The program that a hidden subcommand names, or undefined for any other argument. */
export function selfProgramOf(argument: string | undefined): SelfProgram | undefined {
  return (Object.keys(SELF_SCRIPTS) as SelfProgram[]).find((program) => `__${program}` === argument);
}
