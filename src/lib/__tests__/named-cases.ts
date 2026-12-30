/**
 * Named cases for a test that checks one behaviour over many inputs. The case
 * name goes in front of the matcher's own message, so a failure still says
 * which case broke and keeps its diff.
 */
export async function named(name: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (error) {
    throw withCaseName(name, error);
  }
}

/**
 * Every row of a table against the same check; the keys are the case names.
 * All rows run: a failure reports each failing row with its own diff.
 */
export function eachCase<Row>(rows: Record<string, Row>, check: (row: Row) => void): void {
  const entries = Object.entries(rows);
  // An empty table would pass without checking anything.
  if (entries.length === 0) throw new Error("eachCase: no rows");
  const failed: Error[] = [];
  for (const [name, row] of entries) {
    try {
      const result: unknown = check(row);
      // Its failures would arrive after the test: silently green.
      if (result instanceof Promise) throw new Error("eachCase: the check is async; use named()");
    } catch (error) {
      failed.push(withCaseName(name, error));
    }
  }
  report(failed, entries.length);
}

/**
 * Cases of ONE behaviour whose bodies differ, each written like a small test.
 * `reset` puts the state back before every case but the first: pass what the
 * file's own afterEach and beforeEach do. All cases run, as in eachCase.
 */
export async function inTurn(rows: Record<string, () => unknown>, reset?: () => unknown): Promise<void> {
  const entries = Object.entries(rows);
  if (entries.length === 0) throw new Error("inTurn: no cases");
  const failed: Error[] = [];
  for (const [i, [name, run]] of entries.entries()) {
    try {
      if (i > 0) await reset?.();
      await run();
    } catch (error) {
      failed.push(withCaseName(name, error));
    }
  }
  report(failed, entries.length);
}

/** Throw one error that carries every failing case. */
function report(failed: Error[], total: number): void {
  const [first] = failed;
  if (!first) return;
  if (failed.length > 1) first.message = `${failed.length} of ${total} cases failed\n\n${failed.map((e) => e.message).join("\n\n")}`;
  throw first;
}

function withCaseName(name: string, error: unknown): Error {
  const e = error instanceof Error ? error : new Error(String(error));
  e.message = `[case: ${name}] ${e.message}`;
  return e;
}
