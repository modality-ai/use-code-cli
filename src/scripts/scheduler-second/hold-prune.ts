// Hold-queue janitor: drops ~/.use-code-cli/hold/<pid>/ directories whose
// process has exited. Live targets are pruned by their own drain or interrupt;
// nothing else ever runs for a dead one, so without this its directory stays.
// Triggered by src/scripts/scheduler-tasks/second.ts once a minute.

import { pruneDeadTargets } from "../../lib/send-hold";
import { createTickLogger } from "../../lib/tick-logger";

export const schedule: string = "* * * * *";
export const timeZone: string = "UTC";

export interface HoldPruneDeps {
  pruneDeadTargets?: typeof pruneDeadTargets;
}

/** Prune the hold directories of dead targets. Never throws. */
export async function run(deps?: HoldPruneDeps): Promise<void> {
  const log = createTickLogger("hold-prune");
  try {
    const pruned = await (deps?.pruneDeadTargets ?? pruneDeadTargets)();
    if (pruned.length > 0) log(`pruned ${pruned.length} dead target dir(s): ${pruned.join(", ")}`);
  } catch (err) {
    log(`prune failed: ${(err as Error)?.message ?? String(err)}`);
  }
}

export default { schedule, timeZone, run };
