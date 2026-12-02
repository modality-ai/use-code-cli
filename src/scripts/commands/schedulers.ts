import { z } from "zod";
import { isJsonMode, optionalValueFlag, renderTable, type CLICommand } from "modality-cli-kit";
import { loadTasks } from "../../runner/scheduler";
import { cronTime } from "../../lib/cron";
import { readScheduleStore, type ScheduleEntry } from "../../lib/schedule-store";
import { scan } from "../scheduler-tasks/second";

const SchedulersArgsSchema = z.object({
  dir: z.string().optional().describe("Target folder containing task modules"),
  run: optionalValueFlag("").describe("Run tasks once. Bare = all; pass a file path to run only that module."),
  target: z.string().optional().describe("Specific task/module file to run (suppresses listing)"),
});

type SchedulersArgs = z.infer<typeof SchedulersArgsSchema>;

function timingLabel(entry: ScheduleEntry): string {
  if (entry.timing.kind === "once") {
    return entry.endsOn ? `${entry.endsOn} ${cronTime(entry.timing.cron)}` : "once";
  }
  return entry.timing.cron;
}

function scheduleEntryRow(entry: ScheduleEntry): string[] {
  return [
    entry.id,
    entry.whatToDo,
    entry.project,
    timingLabel(entry),
    entry.enabled ? "enabled" : "disabled",
    entry.updatedAt,
  ];
}

function readUserSchedule() {
  try {
    const store = readScheduleStore();
    const entries = store.entries.filter((entry) => entry.deletedAt === null);
    return { entries, count: entries.length, recovery: store.recovery };
  } catch (error) {
    return {
      entries: [] as ScheduleEntry[],
      count: 0,
      recovery: { state: "corrupt" as const, writesPaused: true },
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function schedulers(args: SchedulersArgs) {
  const tasks = await loadTasks(args.dir);
  const secondModules = await scan();
  const userSchedule = readUserSchedule();

  const runArg = args.run === undefined || args.run === "" ? undefined : args.run;
  const runTarget = args.target ?? (typeof runArg === "string" && runArg.length > 0 ? runArg : undefined);
  const runAll = args.run === "";

  const matchFile = (n: string) => !runTarget || n.endsWith(runTarget) || n === runTarget;
  const runTasksList = tasks.filter((t) => matchFile(t.name));
  const runSecondList = secondModules.filter((m) => matchFile(m.name));

  if (runTarget || runAll || args.run !== undefined) {
    for (const t of runTasksList) {
      try { await t.run(); } catch { /* swallow */ }
    }
    for (const m of runSecondList) {
      try { await m.run(); } catch { /* swallow */ }
    }
  }

  const hasArgs = Boolean(args.dir) || args.run !== undefined || Boolean(args.target);
  const showTables = !hasArgs;
  if (!isJsonMode() && showTables) {
    console.log("Code cron tasks:");
    if (tasks.length > 0) {
      renderTable(["name", "schedule", "intervalMs"], tasks.map((t) => [t.name, t.schedule ?? "—", t.intervalMs != null ? String(t.intervalMs) : "—"]));
    } else {
      console.log("  (none)");
    }
    console.log();
    console.log("Code second-level tasks:");
    if (secondModules.length > 0) {
      renderTable(["name", "schedule", "timeZone"], secondModules.map((m) => [m.name, m.schedule ?? "—", m.timeZone ?? "—"]));
    } else {
      console.log("  (none)");
    }
    console.log();
    console.log("Your schedule:");
    if ("error" in userSchedule) {
      console.log(`  (unavailable: ${userSchedule.error})`);
    } else if (userSchedule.recovery.state === "corrupt") {
      console.log("  (unavailable: schedule storage is corrupt; writes are paused until it is resolved)");
    } else if (userSchedule.entries.length > 0) {
      renderTable(["id", "whatToDo", "project", "when", "enabled", "updatedAt"], userSchedule.entries.map(scheduleEntryRow));
    } else {
      console.log("  (none)");
    }
  }

  return {
    success: true,
    data: {
      cronTasks: tasks.map((t) => ({ name: t.name, schedule: t.schedule ?? null, intervalMs: t.intervalMs ?? null })),
      secondTasks: secondModules.map((m) => ({ name: m.name, schedule: m.schedule ?? null, timeZone: m.timeZone ?? null })),
      schedule: {
        entries: userSchedule.entries,
        count: userSchedule.count,
        recovery: userSchedule.recovery,
        ...("error" in userSchedule ? { error: userSchedule.error } : {}),
      },
    },
  };
}

export const schedulersCommand: CLICommand = {
  name: "schedulers",
  description: "Debug code-defined scheduler tasks: list discovered task modules and armed cron expressions",
  inputSchema: SchedulersArgsSchema,
  positionalKeys: ["target"],
  execute: schedulers,
  examples: [
    "use-code-cli schedulers",
    "use-code-cli schedulers --run",
    "use-code-cli schedulers --run src/scripts/scheduler-second/session-status.ts",
  ],
};
