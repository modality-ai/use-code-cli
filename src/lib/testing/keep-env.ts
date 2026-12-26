import { afterAll } from "bun:test";

/**
 * S6: call at the top of a test file, before it writes these process.env keys:
 * their values now are put back after the file's last test. Every test file
 * runs in one process, so a file that leaves HOME (or any key) changed breaks
 * the files after it; tools/test-env-guard.ts fails the run when one does.
 */
export function keepEnv(...keys: string[]): void {
  const saved = keys.map((key) => [key, process.env[key]] as const);
  afterAll(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}
