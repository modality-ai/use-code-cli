// Cloud-Scheduler-style cron runner using Bun's built-in runtime cron
// (Bun.cron). Discovers task modules under src/scripts/scheduler-tasks/.
// Bun.cron is 5-field (minute granularity); sub-minute cadences use the
// intervalMs fallback.

import { basename, join } from "node:path";
import { codeRoot } from "../lib/app-root";
import { otherPrimaryServer } from "../lib/primary-server";
import { loadModule, moduleFilesIn } from "../lib/server/module-loader";

export interface ScheduledTask {
  name: string;
  run: () => void | Promise<void>;
  schedule?: string;
  timeZone?: string;
  intervalMs?: number;
  /** INFO: Stops what the task keeps running, when another server does the scheduled work. */
  standDown?: () => void;
}

/** Compute the next fire time for a 5-field cron schedule. */
export function nextRun(schedule: string, timeZone?: string, from: Date = new Date()): Date | null {
  try {
    const opts = timeZone ? { tz: timeZone } : {};
    const next = Bun.cron.parse(schedule, from, opts as any);
    return next ?? null;
  } catch {
    return null;
  }
}

/** INFO: A task folder of the running code, whatever the caller's working folder is. */
export function schedulerScriptsDir(name: "scheduler-tasks" | "scheduler-second"): string {
  return join(codeRoot(), "scripts", name);
}

const timers = new Map<ScheduledTask, any>();

/** REASON: Two servers of one home folder would otherwise both send the scheduled messages. */
export async function runTaskIfPrimary(task: ScheduledTask): Promise<void> {
  if (await otherPrimaryServer()) task.standDown?.();
  else await runTask(task);
}

function arm(task: ScheduledTask): void {
  if (task.schedule) {
    const opts = task.timeZone ? { tz: task.timeZone } : {};
    const job = Bun.cron(task.schedule, () => {
      void runTaskIfPrimary(task);
    }, opts as any);
    job.unref?.();
    timers.set(task, job);
  } else if (typeof task.intervalMs === "number" && task.intervalMs > 0) {
    const timer = setInterval(() => {
      void runTaskIfPrimary(task);
    }, task.intervalMs);
    timer.unref?.();
    timers.set(task, timer);
  }
}

export function discoverTaskModules(dir: string = schedulerScriptsDir("scheduler-tasks")): string[] {
  try {
    return moduleFilesIn(dir);
  } catch {
    return [];
  }
}

export async function loadTasks(dir?: string): Promise<ScheduledTask[]> {
  const files = discoverTaskModules(dir);
  const loaded: ScheduledTask[] = [];
  for (const file of files) {
    try {
      const mod: any = await loadModule(file);
      const run = typeof mod?.run === "function" ? mod.run : typeof mod?.default === "function" ? mod.default : null;
      if (run) {
        loaded.push({
          name: file,
          run,
          schedule: typeof mod?.schedule === "string" ? mod.schedule : undefined,
          timeZone: typeof mod?.timeZone === "string" ? mod.timeZone : undefined,
          intervalMs: typeof mod?.intervalMs === "number" ? mod.intervalMs : undefined,
          standDown: typeof mod?.standDown === "function" ? mod.standDown : undefined,
        });
      }
    } catch {
      // Skip modules that fail to load.
    }
  }
  return loaded;
}

export async function runTask(task: ScheduledTask): Promise<void> {
  try {
    await task.run();
  } catch {
    // Swallow; task handles its own diagnostics.
  }
}

export async function runTasks(tasks: ScheduledTask[]): Promise<void> {
  for (const t of tasks) await runTask(t);
}

export async function startScheduler(intervalMs: number = 60_000, dir?: string): Promise<ScheduledTask[]> {
  const tasks = await loadTasks(dir);
  stopScheduler();
  for (const t of tasks) arm(t);
  console.log(`[scheduler] started ${tasks.length} task(s): ${tasks.map((t) => t.name.split("/").pop()).join(", ")}`);
  // Surface second-granularity modules that second.ts will scan at runtime.
  try {
    const secondFiles = moduleFilesIn(schedulerScriptsDir("scheduler-second")).map((file) => basename(file));
    if (secondFiles.length) {
      console.log(`[scheduler] second-level modules: ${secondFiles.join(", ")}`);
    }
  } catch {}
  return tasks;
}

export function stopScheduler(): void {
  // Stop second-level intervals too.
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const sec = require("../scripts/scheduler-tasks/second");
    if (typeof sec?.stopSecondScheduler === "function") sec.stopSecondScheduler();
  } catch {}
  for (const [t, timer] of timers) {
    try {
      if (typeof timer?.stop === "function") timer.stop();
      else {
        clearTimeout(timer);
        clearInterval(timer);
      }
    } catch {}
  }
  timers.clear();
}

