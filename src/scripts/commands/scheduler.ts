import { z } from "zod";
import { cronTime } from "../../lib/cron";
import { isJsonMode, optionalValueFlag, renderTable, type CLICommand } from "modality-cli-kit";
import {
  deleteEntryPermanentlyFromTrash,
  emptyTrashStore,
  moveEntryToTrash,
  readActiveScheduleStore,
  readTrashScheduleStore,
  restoreEntryFromTrash,
  ScheduleStoreCorruptError,
} from "../../lib/stores/schedule-store";
import type { ScheduleEntry } from "../../lib/stores/helper/schedule-entry";

const SchedulerArgsSchema = z.object({
  delete: optionalValueFlag("").describe("Move a domain-1 schedule entry to trash by id"),
  "updated-at": z.string().optional().describe("Expected updatedAt token for id-based actions; defaults to the current entry token"),
  "list-trash": z.boolean().optional().describe("List trashed schedule entries"),
  trash: z.boolean().optional().describe("Alias for --list-trash"),
  restore: optionalValueFlag("").describe("Restore a trashed schedule entry by id"),
  "delete-permanent": optionalValueFlag("").describe("Permanently delete a trashed schedule entry by id"),
  "empty-trash": z.boolean().optional().describe("Permanently remove all trashed schedule entries"),
});

type SchedulerArgs = z.infer<typeof SchedulerArgsSchema>;

function timingLabel(entry: ScheduleEntry): string {
  if (entry.timing.kind === "once") {
    return entry.endsOn ? `${entry.endsOn} ${cronTime(entry.timing.cron)}` : "once";
  }
  return entry.timing.cron;
}

function entryRow(entry: ScheduleEntry): string[] {
  return [
    entry.id,
    entry.whatToDo,
    entry.project,
    timingLabel(entry),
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
      renderTable(["id", "whatToDo", "project", "when", "enabled", "updatedAt"], active.map(entryRow));
    }
  }
  return {
    success: true,
    data: { entries: active, count: active.length },
  };
}

function tokenError(flag: string, value?: string): string | undefined {
  const expected = value?.trim();
  if (expected === undefined) return undefined;
  if (expected === "") return `Missing ${flag} value.`;
  if (Number.isNaN(Date.parse(expected))) return `Invalid ${flag} value: ${value}`;
  return undefined;
}

async function listTrash() {
  const store = await readTrashScheduleStore();
  if (store.recovery.state === "corrupt") {
    return {
      success: false,
      message: "Schedule storage is corrupt; entries cannot be listed reliably until it is resolved.",
      data: { recovery: store.recovery, entries: [], count: 0 },
    };
  }
  const entries = store.entries.filter((entry) => entry.deletedAt !== null);
  if (!isJsonMode()) {
    if (entries.length === 0) {
      console.log("Trash is empty.");
    } else {
      renderTable(
        ["id", "whatToDo", "project", "deletedAt", "updatedAt"],
        entries.map((entry) => [entry.id, entry.whatToDo, entry.project, entry.deletedAt ?? "", entry.updatedAt]),
      );
    }
  }
  return { success: true, data: { entries, count: entries.length, recovery: store.recovery } };
}

function corruptError(error: unknown) {
  if (error instanceof ScheduleStoreCorruptError) {
    return {
      success: false as const,
      message: "Schedule storage is corrupt; writes are paused until it is resolved.",
    };
  }
  return {
    success: false as const,
    message: error instanceof Error ? error.message : String(error),
  };
}

async function deleteEntry(id: string, expectedUpdatedAt?: string) {
  const trimmedId = id.trim();
  if (!trimmedId) {
    return { success: false, message: "Missing schedule entry id for --delete." };
  }

  const invalidToken = tokenError("--updated-at", expectedUpdatedAt);
  if (invalidToken) return { success: false, message: invalidToken };
  const expected = expectedUpdatedAt?.trim();

  try {
    let expectedToken = expected;
    if (!expectedToken) {
      const store = await readActiveScheduleStore();
      expectedToken = store.entries.find((entry) => entry.id === trimmedId)?.updatedAt ?? "";
    }
    const result = await moveEntryToTrash(trimmedId, expectedToken);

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

async function restoreEntry(id: string, expectedUpdatedAt?: string) {
  const trimmedId = id.trim();
  if (!trimmedId) return { success: false, message: "Missing schedule entry id for --restore." };
  const invalidToken = tokenError("--updated-at", expectedUpdatedAt);
  if (invalidToken) return { success: false, message: invalidToken };
  const expected = expectedUpdatedAt?.trim();

  try {
    let expectedToken = expected;
    if (!expectedToken) {
      const store = await readTrashScheduleStore();
      expectedToken = store.entries.find((entry) => entry.id === trimmedId)?.updatedAt ?? "";
    }
    const result = await restoreEntryFromTrash(trimmedId, expectedToken);

    if (result.type === "not-found") {
      return { success: false, message: `Trashed schedule entry not found: ${trimmedId}` };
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
      message: `Restored schedule entry ${trimmedId}.`,
      data: { restored: true, entry: result.entry },
    };
  } catch (error) {
    return corruptError(error);
  }
}

async function deletePermanentEntry(id: string, expectedUpdatedAt?: string) {
  const trimmedId = id.trim();
  if (!trimmedId) return { success: false, message: "Missing schedule entry id for --delete-permanent." };
  const invalidToken = tokenError("--updated-at", expectedUpdatedAt);
  if (invalidToken) return { success: false, message: invalidToken };
  const expected = expectedUpdatedAt?.trim();

  try {
    let expectedToken = expected;
    if (!expectedToken) {
      const store = await readTrashScheduleStore();
      expectedToken = store.entries.find((entry) => entry.id === trimmedId)?.updatedAt ?? "";
    }
    const result = await deleteEntryPermanentlyFromTrash(trimmedId, expectedToken);

    if (result.type === "not-found") {
      return { success: false, message: `Trashed schedule entry not found: ${trimmedId}` };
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
      message: `Permanently deleted schedule entry ${trimmedId}.`,
      data: { deleted: true, permanent: true, entry: result.entry },
    };
  } catch (error) {
    return corruptError(error);
  }
}

async function emptyTrash() {
  try {
    const removed = await emptyTrashStore();
    return {
      success: true,
      message: `Permanently removed ${removed} trashed schedule entries.`,
      data: { removed },
    };
  } catch (error) {
    return corruptError(error);
  }
}

async function scheduler(args: SchedulerArgs) {
  const actions: string[] = [];
  if (args.delete !== undefined) actions.push("--delete");
  if (args.restore !== undefined) actions.push("--restore");
  if (args["delete-permanent"] !== undefined) actions.push("--delete-permanent");
  if (args["empty-trash"]) actions.push("--empty-trash");
  if (args["list-trash"] || args.trash) actions.push("--list-trash");
  if (actions.length > 1) {
    return { success: false, message: `Use one action at a time; received ${actions.join(", ")}.` };
  }

  if (args.restore !== undefined) return restoreEntry(args.restore, args["updated-at"]);
  if (args["delete-permanent"] !== undefined) {
    return deletePermanentEntry(args["delete-permanent"], args["updated-at"]);
  }
  if (args["empty-trash"]) return emptyTrash();
  if (args["list-trash"] || args.trash) return listTrash();
  if (args.delete !== undefined) return deleteEntry(args.delete, args["updated-at"]);

  const store = await readActiveScheduleStore();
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
    "use-code-cli scheduler --list-trash",
    "use-code-cli scheduler --restore <id> [--updated-at <iso>]",
    "use-code-cli scheduler --delete-permanent <id> [--updated-at <iso>]",
    "use-code-cli scheduler --empty-trash",
  ],
};
