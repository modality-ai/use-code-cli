import { ownPids, processFacts, stdoutFile } from "../process-info";

/** A shell of a test: the file it writes to, that nothing else has, and its pid once it runs. */
export interface TestShell { file: string; pid?: number }

/** End these shells and all they started, known by the login session (it keeps its number when its shell is gone) or the file. */
export function endShells(shells: TestShell[]): void {
  if (shells.length === 0) return;
  const pids = new Set(shells.flatMap(({ pid }) => pid ?? []));
  const files = new Set(shells.map(({ file }) => file));
  for (const pid of ownPids()) {
    const [sid, file] = [processFacts(pid)?.sid, stdoutFile(pid)];
    if (!pids.has(pid) && !(sid && pids.has(sid)) && !(file && files.has(file))) continue;
    try { process.kill(pid, "SIGKILL"); } catch { /* it ended */ }
  }
}

/**
 * As a program (see guard in shell-session.ts), it gets {"began": shell}, before it
 * runs and again with its pid, and {"ended": shells}. A process that is just being started cannot be seen, and
 * then runs on without a parent: so it looks again after a test has ended its
 * shells. It does so for all of them when the tests are gone, however that was.
 */
const AGAIN_MS = [20, 100, 300];
if (import.meta.main) {
  const shells = new Map<string, TestShell>();
  const again = async (ended: TestShell[]) => {
    for (const ms of AGAIN_MS) {
      await Bun.sleep(ms);
      endShells(ended);
    }
  };
  for await (const line of console) {
    // The last one is empty.
    const { began, ended } = JSON.parse(line || "{}") as { began?: TestShell; ended?: TestShell[] };
    if (began) shells.set(began.file, began);
    if (ended) {
      for (const { file } of ended) shells.delete(file);
      void again(ended);
    }
  }
  endShells([...shells.values()]);
  await again([...shells.values()]);
}
