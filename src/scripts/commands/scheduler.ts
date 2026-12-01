import { z } from "zod";
import { isJsonMode, optionalValueFlag, renderTable, type CLICommand } from "modality-cli-kit";
import {
  mutateScheduleStore,
  readScheduleStore,
  ScheduleStoreCorruptError,
  type ScheduleEntry,
} from "../../lib/schedule-store";

const SchedulerArgsSchema = z.object({
  delete: optionalValueFlag("").describe("Soft-delete a domain-1 schedule entry by id"),
  "updated-at": z.string().optional().describe("Expected updatedAt token for --delete; defaults to the current entry token"),
});

type SchedulerArgs = z.infer<typeof SchedulerArgsSchema>;

function recurrenceLabel(entry: ScheduleEntry): string {
  if (entry.recurrence.type === "once") {
    return entry.onceAt ? `${entry.onceAt.date} ${entry.onceAt.time}` : "once";
  }
  return entry.recurrence.cron;
}

function entryRow(entry: ScheduleEntry): string[] {
  return [
    entry.id,
    entry.title,
    entry.project,
    recurrenceLabel(entry),
    entry.enabled ? "enabled" : "disabled",
    entry.updatedAt,
  ];
}

function listEntries(entries: ScheduleEntry[]) {
  const active = entries.filter((entry) => entry.deletedAt === null);
  if (!isJsonMode()) {
    if (active.length === 0) {
      console.log("No active schedule entries.");
    } else {
      renderTable(["id", "title", "project", "when", "enabled", "updatedAt"], active.map(entryRow));
    }
  }
  return {
    success: true,
    data: { entries: active, count: active.length },
  };
}

async function deleteEntry(id: string, expectedUpdatedAt?: string) {
  const trimmedId = id.trim();
  if (!trimmedId) {
    return { success: false, message: "Missing schedule entry id for --delete." };
  }

  const expected = expectedUpdatedAt?.trim();
  if (expected !== undefined) {
    if (expected === "") {
      return { success: false, message: "Missing --updated-at value." };
    }
    if (Number.isNaN(Date.parse(expected))) {
      return { success: false, message: `Invalid --updated-at value: ${expectedUpdatedAt}` };
    }
  }

  try {
    const result = await mutateScheduleStore((entries) => {
      const entry = entries.find((candidate) => candidate.id === trimmedId && candidate.deletedAt === null);
      if (!entry) return { type: "not-found" as const };
      const token = expected ?? entry.updatedAt;
      if (entry.updatedAt !== token) return { type: "conflict" as const, entry };
      const now = new Date().toISOString();
      entry.deletedAt = now;
      entry.updatedAt = now;
      return { type: "ok" as const, entry };
    });

    if (result.type === "not-found") {
      return { success: false, message: `Schedule entry not found: ${trimmedId}` };
    }
    if (result.type === "conflict") {
      return {
        success: false,
        message: `Schedule entry ${trimmedId} was updated since ${expected ?? "(current token)"}; re-read and retry.`,
        data: { current: result.entry },
      };
    }
    return {
      success: true,
      message: `Deleted schedule entry ${trimmedId}.`,
      data: { deleted: true, entry: result.entry },
    };
  } catch (error) {
    if (error instanceof ScheduleStoreCorruptError) {
      return {
        success: false,
        message: "Schedule storage is corrupt; writes are paused until it is resolved.",
      };
    }
    return {
      success: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

async function scheduler(args: SchedulerArgs) {
  if (args.delete !== undefined) {
    return deleteEntry(args.delete, args["updated-at"]);
  }

  const store = readScheduleStore();
  if (store.recovery.state === "corrupt") {
    return {
      success: false,
      message: "Schedule storage is corrupt; entries cannot be listed reliably until it is resolved.",
      data: { recovery: store.recovery, entries: [], count: 0 },
    };
  }
  return listEntries(store.entries);
}

export const schedulerCommand: CLICommand = {
  name: "scheduler",
  description: "List and manage domain-1 user schedule entries from ~/.use-code-cli/schedule.json",
  inputSchema: SchedulerArgsSchema,
  execute: scheduler,
  examples: [
    "use-code-cli scheduler",
    "use-code-cli scheduler --delete <id>",
    "use-code-cli scheduler --delete <id> --updated-at <iso>",
  ],
};
