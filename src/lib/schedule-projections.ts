import { aiTool } from "../scripts/index";
import { cronMatchesDate, cronWeekdays, nextCronTime } from "./cron";
import { dateKey } from "./schedule-date";

/**
 * Read-only transcript projections. These are NOT schedule entries, are never
 * persisted, never merged with domain-1 schedule items, and never executed by
 * the schedule runner.
 */
type Execute = (props: Record<string, unknown>) => unknown | Promise<unknown>;

export interface LoopProjection {
  id: string;
  source: "loop";
  readOnly: true;
  sessionIdOrName: string;
  title: string;
  time: string;
  cron: string;
  cadence: string;
  days: number[];
  href: string;
}

export interface MonitorProjection {
  id: string;
  source: "monitor";
  readOnly: true;
  sessionIdOrName: string;
  title: string;
  time: string;
  href: string;
}

interface SessionRef {
  sessionIdOrName: string;
  href: string;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const str = (value: unknown): string =>
  typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";

function titleFromPrompt(prompt: unknown): string {
  const firstLine = str(prompt).split("\n")[0] ?? "";
  return firstLine.replace(/^\s*(?:[-*#>]|\d+[.)])\s*/, "").replace(/\s+/g, " ").trim() || "Scheduled task";
}

function formatTime(date: Date): string {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function cadenceFor(days: number[], recurring: boolean): string {
  if (!recurring) return "Once";
  if (days.length === 7) return "Daily";
  if (days.length === 1) return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][days[0] ?? 0] + "s";
  return days.map((day) => ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][day] ?? "?").join(", ");
}

function sessionRef(value: unknown): SessionRef | undefined {
  const record = asRecord(value) ?? {};
  const sessionIdOrName = str(record.name) || str(record.sessionId) || str(record.pid);
  if (!sessionIdOrName) return undefined;
  return {
    sessionIdOrName,
    href: `/my/session/${encodeURIComponent(sessionIdOrName)}`,
  };
}

function loopId(sessionIdOrName: string, jobId: string): string {
  return `claude:cron:${sessionIdOrName}:${jobId}`;
}

function monitorId(sessionIdOrName: string, taskId: string): string {
  return `claude:monitor:${sessionIdOrName}:${taskId}`;
}

async function loadSessions(execute: Execute, sessionFilter?: string): Promise<SessionRef[]> {
  const result = await execute({ command: "sessions", json: true });
  const candidates = asArray(asRecord(result)?.data).flatMap((row) => {
    const ref = sessionRef(row);
    return ref ? [{ ref, record: asRecord(row) ?? {} }] : [];
  });
  const filtered = sessionFilter
    ? candidates.filter(({ ref, record }) =>
      ref.sessionIdOrName === sessionFilter
      || str(record.sessionId) === sessionFilter
      || str(record.pid) === sessionFilter)
    : candidates;
  return filtered.map(({ ref }) => ref);
}

async function loadSessionDetail(execute: Execute, sessionIdOrName: string): Promise<Record<string, unknown>> {
  const result = await execute({ command: "session", target: sessionIdOrName, json: true });
  return asRecord(asRecord(result)?.data) ?? {};
}

export async function fetchLoopProjections(options: {
  execute?: Execute;
  now?: Date;
  sessionId?: string;
} = {}): Promise<{ date: string; loops: LoopProjection[] }> {
  const execute = options.execute ?? ((props: Record<string, unknown>) => aiTool.execute(props as never));
  const now = options.now ?? new Date();
  const refs = await loadSessions(execute, options.sessionId);
  const loops: LoopProjection[] = [];

  for (const ref of refs) {
    let detail: Record<string, unknown>;
    try {
      detail = await loadSessionDetail(execute, ref.sessionIdOrName);
    } catch {
      continue;
    }
    const crons = asArray(detail.crons);
    crons.forEach((raw, index) => {
      const cron = asRecord(raw) ?? {};
      const expression = str(cron.cron);
      if (!expression) return;
      const days = cronWeekdays(expression);
      const recurring = cron.recurring !== false;
      if (!cronMatchesDate(expression, now)) return;
      if (recurring && !days.includes(now.getDay())) return;
      loops.push({
        id: loopId(ref.sessionIdOrName, str(cron.id) || String(index)),
        source: "loop",
        readOnly: true,
        sessionIdOrName: ref.sessionIdOrName,
        title: titleFromPrompt(cron.prompt),
        time: nextCronTime(expression),
        cron: expression,
        cadence: str(cron.schedule) || cadenceFor(days, recurring),
        days,
        href: ref.href,
      });
    });
  }

  loops.sort((a, b) => a.time.localeCompare(b.time) || a.title.localeCompare(b.title));
  return { date: dateKey(now), loops };
}

export async function fetchMonitorProjections(options: {
  execute?: Execute;
  now?: Date;
  sessionId?: string;
} = {}): Promise<{ date: string; monitors: MonitorProjection[] }> {
  const execute = options.execute ?? ((props: Record<string, unknown>) => aiTool.execute(props as never));
  const now = options.now ?? new Date();
  const refs = await loadSessions(execute, options.sessionId);
  const monitors: MonitorProjection[] = [];

  for (const ref of refs) {
    let detail: Record<string, unknown>;
    try {
      detail = await loadSessionDetail(execute, ref.sessionIdOrName);
    } catch {
      continue;
    }
    asArray(detail.monitors).forEach((raw, index) => {
      const monitor = asRecord(raw) ?? {};
      const createdAt = Date.parse(str(monitor.createdAt));
      monitors.push({
        id: monitorId(ref.sessionIdOrName, str(monitor.id) || String(index)),
        source: "monitor",
        readOnly: true,
        sessionIdOrName: ref.sessionIdOrName,
        title: str(monitor.description) || "Background monitor",
        time: Number.isNaN(createdAt) ? formatTime(now) : formatTime(new Date(createdAt)),
        href: ref.href,
      });
    });
  }

  monitors.sort((a, b) => a.time.localeCompare(b.time) || a.title.localeCompare(b.title));
  return { date: dateKey(now), monitors };
}
