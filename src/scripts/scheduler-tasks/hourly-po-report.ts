// Hourly PO check-in: finds the product-owner session of every project that
// has one running and asks it for a short report of the last and next hour.
//
// Runs from src/runner/scheduler.ts on a 5-field cron (Bun.cron is minute-level).

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { deliver, liveSessions, type LiveSession } from "../../lib/peer";
import { recognizePoSession } from "../../lib/po-session";
import { getProjectPo } from "../../lib/project-store";
import { encodeProjectDir } from "../../lib/sessions";
import { withLock } from "../../lib/file-lock";
import { writeFileAtomicSync } from "../../lib/atomic-write";
import { createTickLogger } from "../../lib/tick-logger";

export const schedule = "0 * * * *";
export const timeZone = "UTC";

const pad2 = (n: number): string => String(n).padStart(2, "0");

/**
 * The hour range being reported, in UTC (the clock the schedule's hour bucket
 * uses): "14:00 - 15:00", wrapping to "23:00 - 00:00" at midnight.
 */
export function hourRange(now: Date): string {
  const start = now.getUTCHours();
  return `${pad2(start)}:00 - ${pad2((start + 1) % 24)}:00`;
}

/** The check-in message, in plain English, naming the hour range it covers. */
export function hourlyPoPrompt(now: Date): string {
  return [
    `Hourly check-in for ${hourRange(now)} (UTC). Reply with a short status, in plain English:`,
    "",
    "1. What happened in the last hour",
    "2. What problems came up in the last hour that you are working through now",
    "3. What you plan to handle in the next hour",
  ].join("\n");
}

export interface HourlyPoReportDeps {
  liveSessions?: () => Promise<LiveSession[]>;
  deliver?: (session: LiveSession, message: string) => Promise<string>;
  /** The PO name a project configures for its workspace. */
  projectPo?: (cwd: string) => string;
  now?: () => Date;
}

interface ReportState {
  /** Hour bucket already sent, `YYYY-MM-DDTHH` (UTC). */
  occurrence: string;
  sentAt?: string;
  sessions?: string[];
}

function stateDir(): string {
  return join(process.env.HOME || homedir(), ".use-code-cli");
}

function stateFile(): string {
  return join(stateDir(), "hourly-po-report.json");
}

function occurrenceKey(at: Date): string {
  return at.toISOString().slice(0, 13);
}

function readState(): ReportState | null {
  try {
    if (!existsSync(stateFile())) return null;
    const raw = JSON.parse(readFileSync(stateFile(), "utf8"));
    if (!raw || typeof raw !== "object" || typeof raw.occurrence !== "string") return null;
    return raw as ReportState;
  } catch {
    return null;
  }
}

function writeState(state: ReportState): void {
  try {
    mkdirSync(stateDir(), { recursive: true });
    writeFileAtomicSync(stateFile(), JSON.stringify(state));
  } catch (e) {
    console.error("hourly-po-report: persist failed", e);
  }
}

/**
 * One PO per project: group the live sessions by workspace, then let
 * recognizePoSession pick the session the project names as its PO.
 * Sessions without a workspace path cannot be matched to a project and
 * are skipped.
 */
export function poSessions(
  live: readonly LiveSession[],
  projectPo: (cwd: string) => string,
): LiveSession[] {
  const byProject = new Map<string, LiveSession[]>();
  for (const s of live) {
    if (!s || typeof s.cwd !== "string" || !s.cwd) continue;
    const list = byProject.get(s.cwd) ?? [];
    list.push(s);
    byProject.set(s.cwd, list);
  }
  const targets: LiveSession[] = [];
  for (const [cwd, list] of byProject) {
    const po = recognizePoSession(list, projectPo(cwd));
    if (po) targets.push(po);
  }
  return targets;
}

/** Send the hourly check-in to every running PO, at most once per hour. */
export async function run(deps: HourlyPoReportDeps = {}): Promise<void> {
  const liveFn = deps.liveSessions ?? liveSessions;
  const deliverFn = deps.deliver ?? deliver;
  const projectPoFn =
    deps.projectPo ?? ((cwd: string) => getProjectPo(encodeProjectDir(cwd), cwd));
  const nowFn = deps.now ?? (() => new Date());
  const tickLog = createTickLogger("hourly-po-report");

  try {
    await withLock(
      join(stateDir(), "hourly-po-report.lock"),
      async () => {
        const now = nowFn();
        const occurrence = occurrenceKey(now);
        // Several server processes may run the scheduler: the lock plus this
        // hour bucket keep the check-in to one send per hour.
        if (readState()?.occurrence === occurrence) {
          tickLog(`already sent for ${occurrence}`);
          return;
        }

        const live = await liveFn();
        const targets = poSessions(live, projectPoFn);
        tickLog(`${live.length} live session(s), ${targets.length} PO session(s)`);

        const sent: string[] = [];
        for (const s of targets) {
          try {
            await deliverFn(s, hourlyPoPrompt(now));
            sent.push(s.sessionId);
          } catch (e) {
            const reason = e instanceof Error ? e.message : String(e);
            tickLog(`deliver to ${s.sessionId || s.name} failed: ${reason}`);
          }
        }

        writeState({ occurrence, sentAt: now.toISOString(), sessions: sent });
      },
      { staleMs: 60_000 },
    );
  } catch {
    // Never break the host process.
  }
}
