export type CommandResult = { exitCode: number; stderr: string };
export type RunCommand = (argv: string[]) => Promise<CommandResult>;

let runCommandOverride: RunCommand | undefined;

/** Run commands in-process in tests: each real process start costs ~30ms. */
export function setRunCommandForTests(fn: RunCommand | undefined): void {
  runCommandOverride = fn;
}

/** Run argv, discarding stdout; returns the exit code and trimmed stderr. */
export async function runCommand(argv: string[]): Promise<CommandResult> {
  if (runCommandOverride) return runCommandOverride(argv);
  const proc = Bun.spawn(argv, { stdout: "ignore", stderr: "pipe", env: process.env });
  const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  return { exitCode, stderr: stderr.trim() };
}
