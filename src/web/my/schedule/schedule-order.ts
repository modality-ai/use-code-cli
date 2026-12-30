import { cronFirstTime } from "../../../lib/cron";

/** The fields the All view orders by. */
export interface OrderableEntry {
  id: string;
  whatToDo: string;
  endsOn: string | null;
  timing: { cron: string };
}

/**
 * The All view's order. It is a catalog, not an agenda, so the order must not
 * change with the wall clock: entries with an end date first (soonest end
 * first), then by the rule's earliest time of day, then by title, then by id.
 */
function compareAllEntries(a: OrderableEntry, b: OrderableEntry): number {
  if (a.endsOn && b.endsOn) {
    const byEnd = a.endsOn.localeCompare(b.endsOn);
    if (byEnd !== 0) return byEnd;
  } else if (a.endsOn) {
    return -1;
  } else if (b.endsOn) {
    return 1;
  }
  const byTime = cronFirstTime(a.timing.cron).localeCompare(cronFirstTime(b.timing.cron));
  if (byTime !== 0) return byTime;
  const byTitle = a.whatToDo.localeCompare(b.whatToDo);
  if (byTitle !== 0) return byTitle;
  return a.id.localeCompare(b.id);
}

export function sortAllEntries<T extends OrderableEntry>(entries: T[]): T[] {
  return [...entries].sort(compareAllEntries);
}
