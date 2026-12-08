"use client";

import React, { useEffect, useMemo, useState } from "react";
import Breadcrumb from "../../../lib/ui/molecules/Breadcrumb";
import { cronTime, cronWeekdays } from "../../../lib/cron";
import { cadenceForDays } from "../../../lib/schedule";
import type { LoopProjection, MonitorProjection } from "../../../lib/schedule-projections";
import {
  DAY_LETTERS,
  dateKey,
  headerDate,
  longDate,
  parseDate,
  shortDate,
  todayKey,
  weekOf,
  WEEKDAYS,
} from "../../../lib/schedule-date";
import {
  eyebrow,
  emptySchedule,
  takeScheduleNotice,
  type ScheduleData,
  type ScheduleItem,
} from "./schedule-model";

type PatchResult =
  | { ok: true; updatedAt?: string }
  | { ok: false; kind: "conflict"; current?: unknown }
  | { ok: false; kind: "error"; message: string };

async function patchCompletion(input: {
  id: string;
  date: string;
  value: boolean;
  expectedUpdatedAt?: string;
}): Promise<PatchResult> {
  try {
    const response = await fetch("/my/api/schedule", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: input.id,
        expectedUpdatedAt: input.expectedUpdatedAt ?? "",
        patch: { completed: { date: input.date, value: input.value } },
      }),
    });
    if (response.status === 409) {
      const payload = (await response.json().catch(() => null)) as { data?: unknown } | null;
      return { ok: false, kind: "conflict", current: payload?.data };
    }
    if (!response.ok) {
      const payload = (await response.json().catch(() => null)) as { error?: unknown } | null;
      const detail = typeof payload?.error === "string" ? payload.error : `request failed with ${response.status}`;
      return { ok: false, kind: "error", message: detail };
    }
    const payload = (await response.json().catch(() => null)) as { data?: { updatedAt?: unknown } } | null;
    const updatedAt = payload?.data?.updatedAt;
    return { ok: true, updatedAt: typeof updatedAt === "string" ? updatedAt : undefined };
  } catch (cause) {
    return {
      ok: false,
      kind: "error",
      message: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

async function loadProjection<T>(url: string, key: "loops" | "monitors"): Promise<T[]> {
  const response = await fetch(url);
  const payload = await response.json();
  if (!response.ok || !payload?.success || !payload?.data) {
    throw new Error(payload?.error || `Request failed with ${response.status}`);
  }
  const rows = payload.data[key];
  return Array.isArray(rows) ? (rows as T[]) : [];
}

type Tab = "all" | "once" | "routines";

type ViewMode = "day" | "all";

interface AllScheduleEntry {
  id: string;
  whatToDo: string;
  href: string;
  enabled: boolean;
  endsOn: string | null;
  timing: { kind: "once" | "routine"; cron: string; timeZone: string };
  updatedAt: string;
}

const TABS: Array<{ id: Tab; label: string }> = [
  { id: "all", label: "All" },
  { id: "once", label: "Once" },
  { id: "routines", label: "Routines" },
];

function CheckCircle({ checked, onClick, title, disabled = false, blocked = false }: {
  checked: boolean;
  onClick: () => void;
  title: string;
  disabled?: boolean;
  blocked?: boolean;
}) {
  const circle = (
    <span
      className={`flex h-[22px] w-[22px] items-center justify-center rounded-full border-2 transition-colors duration-150 group-active:scale-95 ${
        checked ? "border-accent-collaboration bg-accent-collaboration" : "border-border bg-transparent"
      }`}
    >
      {checked && (
        <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" aria-hidden="true">
          <path d="M3.5 8.5l3 3 6-6.5" fill="none" stroke="white" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )}
    </span>
  );
  if (blocked) {
    return (
      <span
        className="group flex h-11 w-11 shrink-0 items-center justify-center rounded-full opacity-50"
        role="img"
        aria-label={`Completion unavailable: schedule storage writes are paused (${title})`}
      >
        {circle}
      </span>
    );
  }
  if (disabled) {
    return (
      <span className="group flex h-11 w-11 shrink-0 items-center justify-center rounded-full" role="img" aria-label="Completion unavailable: disabled item">
        {circle}
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={checked}
      aria-label={`${checked ? "Mark incomplete" : "Mark complete"}: ${title}`}
      className="group flex h-11 w-11 shrink-0 items-center justify-center rounded-full cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
    >
      {circle}
    </button>
  );
}

function ScheduleCard({
  item,
  checked,
  writesPaused,
  onToggle,
}: {
  item: ScheduleItem;
  checked: boolean;
  writesPaused: boolean;
  onToggle: (id: string) => void;
}) {
  const isRoutine = item.kind === "routine";
  const disabled = item.enabled === false;
  const titleClass = `truncate text-[15px] font-semibold leading-5 ${checked ? "line-through decoration-border" : ""}`;
  const detailHref = `/my/schedule/${encodeURIComponent(item.id)}`;
  const title = (
    <a href={detailHref} className={`${titleClass} hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus`}>
      {item.whatToDo}
    </a>
  );
  const detail = item.cadence;

  return (
    <article data-schedule-id={item.id} data-source="schedule" className={`schedule-card ${checked ? "opacity-70" : ""} ${disabled ? "opacity-50" : ""}`}>
      <div className="flex items-start gap-1.5">
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-3">
            <time className="font-code text-xs font-medium tabular-nums text-text-muted">{item.time}</time>
            {title}
          </div>
          <p className="mt-2 flex items-center gap-2 text-xs font-medium leading-4">
            <span className="font-medium text-accent-collaboration">Your schedule</span>
            <span className={`h-1.5 w-1.5 rounded-full ${isRoutine ? "bg-accent-collaboration" : "bg-orange"}`} aria-hidden="true" />
            <span className={isRoutine ? "text-accent-collaboration" : "text-orange"}>
              {isRoutine ? "Routine" : "Once"}
            </span>
            {disabled && <span className="text-text-muted">• Disabled</span>}
            <span className="text-text-muted">• {detail}</span>
          </p>
        </div>
        <CheckCircle
          checked={checked}
          onClick={() => onToggle(item.id)}
          title={item.whatToDo}
          disabled={disabled}
          blocked={writesPaused}
        />
      </div>
    </article>
  );
}

function sortAllEntries(entries: AllScheduleEntry[]): AllScheduleEntry[] {
  return [...entries].sort((a, b) => {
    if (a.endsOn && b.endsOn) {
      const byEnd = a.endsOn.localeCompare(b.endsOn);
      if (byEnd !== 0) return byEnd;
    } else if (a.endsOn) {
      return -1;
    } else if (b.endsOn) {
      return 1;
    }
    const byTime = cronTime(a.timing.cron).localeCompare(cronTime(b.timing.cron));
    if (byTime !== 0) return byTime;
    return a.whatToDo.localeCompare(b.whatToDo);
  });
}

function AllScheduleCard({ entry }: { entry: AllScheduleEntry }) {
  const isRoutine = entry.timing.kind === "routine";
  const disabled = entry.enabled === false;
  const time = cronTime(entry.timing.cron);
  const cadence = isRoutine ? cadenceForDays(cronWeekdays(entry.timing.cron), true) : "One-time";
  const detailHref = `/my/schedule/${encodeURIComponent(entry.id)}`;

  return (
    <article
      data-schedule-id={entry.id}
      data-source="schedule"
      data-readonly="true"
      data-testid="schedule-all-entry"
      className={`schedule-card ${disabled ? "opacity-50" : ""}`}
    >
      <div className="flex items-baseline gap-3">
        <time className="font-code text-xs font-medium tabular-nums text-text-muted">{time}</time>
        <a
          href={detailHref}
          className="truncate text-[15px] font-semibold leading-5 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        >
          {entry.whatToDo}
        </a>
      </div>
      <p className="mt-2 flex flex-wrap items-center gap-2 text-xs font-medium leading-4">
        <span className="font-medium text-accent-collaboration">Your schedule</span>
        <span className={`h-1.5 w-1.5 rounded-full ${isRoutine ? "bg-accent-collaboration" : "bg-orange"}`} aria-hidden="true" />
        <span className={isRoutine ? "text-accent-collaboration" : "text-orange"}>{isRoutine ? "Routine" : "Once"}</span>
        <span className="text-text-muted">• {cadence}</span>
        <span className="text-text-muted">• {disabled ? "Disabled" : "Enabled"}</span>
        {entry.endsOn && <span className="text-text-muted">• Ends {shortDate(entry.endsOn)}</span>}
      </p>
    </article>
  );
}

function SkeletonCards() {
  return (
    <div className="space-y-3" aria-hidden="true">
      {[0, 1, 2].map((index) => (
        <div key={index} className="schedule-card">
          <div className="flex items-center gap-3">
            <div className="schedule-skeleton h-3 w-10 rounded-sm" />
            <div className="schedule-skeleton h-4 w-40 rounded-sm" />
            <div className="schedule-skeleton ml-auto h-[22px] w-[22px] rounded-full" />
          </div>
          <div className="schedule-skeleton mt-3 h-3 w-28 rounded-sm" />
        </div>
      ))}
    </div>
  );
}

function DayPill({ label, active, today }: { label: string; active: boolean; today: boolean }) {
  return (
    <span
      aria-label={`${label}${active ? ", active routine day" : ""}${today ? ", today" : ""}`}
      className={`relative flex h-11 w-11 flex-col items-center justify-center rounded-[14px] text-center ${
        active ? "border border-teal-line bg-teal-soft text-accent-collaboration" : "text-text-muted"
      }`}
    >
      <span className="text-[10px] font-medium uppercase leading-[14px] tracking-[0.12em]">{label}</span>
      {today && <span className="absolute bottom-1 h-1 w-1 rounded-full bg-orange" aria-hidden="true" />}
    </span>
  );
}

function readDateParam(): string | null {
  if (typeof window === "undefined") return null;
  const value = new URLSearchParams(window.location.search).get("date");
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  return dateKey(parseDate(value)) === value ? value : null;
}

function readViewParam(): ViewMode {
  if (typeof window === "undefined") return "day";
  return new URLSearchParams(window.location.search).get("view") === "all" ? "all" : "day";
}

export default function ScheduleApp({ initial }: { initial?: ScheduleData }) {
  const [selectedDate, setSelectedDate] = useState(() =>
    readDateParam() ?? initial?.date ?? todayKey());
  const [schedule, setSchedule] = useState<ScheduleData>(() => initial ?? emptySchedule(selectedDate));
  const [viewMode, setViewMode] = useState<ViewMode>(() => readViewParam());
  const [hydrated, setHydrated] = useState(false);
  const [allEntries, setAllEntries] = useState<AllScheduleEntry[]>([]);
  const [tab, setTab] = useState<Tab>("all");
  const [completed, setCompleted] = useState<Set<string>>(() => new Set());
  const [loading, setLoading] = useState(() => !initial || readViewParam() === "all");
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [loops, setLoops] = useState<LoopProjection[]>([]);
  const [monitors, setMonitors] = useState<MonitorProjection[]>([]);
  const [loopsError, setLoopsError] = useState<string | null>(null);
  const [monitorsError, setMonitorsError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [recovery, setRecovery] = useState<{ state: string; writesPaused: boolean } | null>(null);

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      try {
        const url = viewMode === "all"
          ? "/my/api/schedule?all=1"
          : `/my/api/schedule?date=${encodeURIComponent(selectedDate)}`;
        const response = await fetch(url);
        const payload = await response.json();
        if (!response.ok || !payload?.success || !payload?.data) {
          throw new Error(payload?.error || `Request failed with ${response.status}`);
        }
        if (!cancelled) {
          if (viewMode === "all") {
            const data = payload.data as {
              entries?: AllScheduleEntry[];
              recovery?: { state: string; writesPaused: boolean };
            };
            setAllEntries(Array.isArray(data.entries) ? data.entries : []);
            setRecovery(data.recovery ?? null);
          } else {
            const loaded = payload.data as ScheduleData & { recovery?: { state: string; writesPaused: boolean } };
            setSchedule(loaded);
            setCompleted(new Set(loaded.items.filter((item) => item.completed).map((item) => item.id)));
            setRecovery(loaded.recovery ?? null);
          }
          setError(null);
        }
      } catch (cause) {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }

      if (cancelled) return;

      // Separate read-only domains, each fetched independently: a projection
      // failure never hides the user's schedule.
      const [loopResult, monitorResult] = await Promise.allSettled([
        loadProjection<LoopProjection>("/my/api/loops", "loops"),
        loadProjection<MonitorProjection>("/my/api/monitors", "monitors"),
      ]);
      if (cancelled) return;
      if (loopResult.status === "fulfilled") {
        setLoops(loopResult.value);
        setLoopsError(null);
      } else {
        setLoopsError(loopResult.reason instanceof Error ? loopResult.reason.message : String(loopResult.reason));
      }
      if (monitorResult.status === "fulfilled") {
        setMonitors(monitorResult.value);
        setMonitorsError(null);
      } else {
        setMonitorsError(monitorResult.reason instanceof Error ? monitorResult.reason.message : String(monitorResult.reason));
      }
    };

    void load();
    return () => { cancelled = true; };
  }, [reload, selectedDate, viewMode]);

  useEffect(() => {
    setHydrated(true);
  }, []);

  useEffect(() => {
    const message = takeScheduleNotice();
    if (message) setNotice(message);
  }, []);

  const writesPaused = recovery?.writesPaused === true;
  // Render the server's day shell on the first client pass so hydration
  // matches, then apply ?view=all without a flash of the wrong data.
  const shownView: ViewMode = hydrated ? viewMode : "day";

  const selectDate = (next: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(next) || next === selectedDate) return;
    setSelectedDate(next);
    setLoading(true);
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      params.set("date", next);
      params.delete("view");
      window.history.replaceState(null, "", `?${params.toString()}`);
    }
  };

  const selectView = (next: ViewMode) => {
    if (next === viewMode) return;
    setViewMode(next);
    setLoading(true);
    setConflict(null);
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    if (next === "all") params.set("view", "all");
    else params.delete("view");
    const search = params.toString();
    window.history.replaceState(null, "", search ? `?${search}` : window.location.pathname);
  };

  const toggleComplete = (id: string) => {
    if (writesPaused) {
      setConflict("Schedule storage is read-only while recovery is unresolved. Completion was not saved.");
      return;
    }
    const item = schedule.items.find((candidate) => candidate.id === id);
    if (!item || item.enabled === false) return;

    const previousCompleted = new Set(completed);
    const next = new Set(completed);
    const value = !next.has(id);
    if (value) next.add(id);
    else next.delete(id);
    setCompleted(next);
    setConflict(null);

    void patchCompletion({
      id,
      date: selectedDate,
      value,
      expectedUpdatedAt: item.updatedAt,
    }).then((result) => {
      if (result.ok) {
        if (result.updatedAt) {
          setSchedule((previous) => ({
            ...previous,
            items: previous.items.map((entry) =>
              entry.id === id ? { ...entry, updatedAt: result.updatedAt, completed: value } : entry),
          }));
        }
        return;
      }

      // Revert optimistic state — never leave a rejected toggle looking saved.
      setCompleted(previousCompleted);
      if (result.kind === "conflict") {
        const current = result.current as { updatedAt?: unknown; whatToDo?: unknown } | undefined;
        const whatToDo = typeof current?.whatToDo === "string" ? current.whatToDo : item.whatToDo;
        setConflict(
          `Conflict: "${whatToDo}" changed on the server. Your change was not saved. Reload to reconcile the latest state.`,
        );
        return;
      }
      setConflict(`Could not save completion: ${result.message}. Your change was not saved.`);
    });
  };

  const visibleItems = useMemo(() => {
    if (tab === "all") return schedule.items;
    // The tab id is plural ("routines") while the item kind is singular
    // ("routine"); comparing them directly matched nothing on the Routines tab.
    const kind = tab === "once" ? "once" : "routine";
    return schedule.items.filter((item) => item.kind === kind);
  }, [schedule.items, tab]);

  const visibleAllEntries = useMemo(() => {
    const sorted = sortAllEntries(allEntries);
    if (tab === "all") return sorted;
    const kind = tab === "once" ? "once" : "routine";
    return sorted.filter((entry) => entry.timing.kind === kind);
  }, [allEntries, tab]);

  // The header reports what the tab actually shows. countToday has no kind
  // filter, so with Once or Routines selected it disagreed with the list
  // underneath; disabled entries still do not count (they render muted, and
  // their day dots are off), which is why this is not visibleItems.length.
  const shownCount = useMemo(
    () => visibleItems.filter((item) => item.enabled !== false).length,
    [visibleItems],
  );

  const weekDays = useMemo(
    () => weekOf(selectedDate).map((day) => ({ day, key: dateKey(day) })),
    [selectedDate],
  );
  const today = todayKey();
  const todayWeekday = parseDate(today).getDay();

  const handleTabKey = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const offset = event.key === "ArrowRight" ? 1 : -1;
    const current = TABS.findIndex((entry) => entry.id === tab);
    const next = TABS[(current + offset + TABS.length) % TABS.length];
    if (next) setTab(next.id);
  };

  return (
    <>
      <main className="schedule-page mx-auto w-full max-w-[440px] px-5 pb-28 pt-5 md:max-w-[880px] md:pb-8 xl:max-w-[1120px]">
        <Breadcrumb
          className="mb-4 flex flex-wrap items-center gap-2"
          items={[
            { label: "Home", href: "/" },
            { label: "Schedule" },
          ]}
        >
          <span className="ml-auto text-xs font-medium tabular-nums text-text-muted" aria-live="polite">
            {shownView === "all" ? allEntries.length : shownCount} scheduled
          </span>
        </Breadcrumb>
        {recovery && recovery.state !== "ok" && (
          <div className="mt-3 rounded-[16px] border border-orange bg-orange/10 p-3 text-sm text-orange" role="alert">
            {recovery.state === "recovered"
              ? "Schedule storage was recovered from a backup. Review your entries before making changes."
              : "Schedule storage is corrupt — writes are paused until it is resolved. Add, edit, and completion actions are unavailable."}
          </div>
        )}
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <p className={eyebrow} suppressHydrationWarning>
            {shownView === "all" ? "All schedules" : headerDate(selectedDate)}
          </p>
          <div className="flex items-center gap-2">
            <div
              role="group"
              aria-label="Schedule view"
              className="inline-flex rounded-[12px] bg-shell p-1"
            >
              <button
                type="button"
                data-testid="schedule-view-day"
                aria-pressed={shownView === "day"}
                onClick={() => selectView("day")}
                className={`min-h-9 cursor-pointer rounded-[9px] px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus ${
                  shownView === "day" ? "bg-surface text-text-primary shadow-sm" : "text-text-muted hover:text-text-primary"
                }`}
              >
                Day
              </button>
              <button
                type="button"
                data-testid="schedule-view-all"
                aria-pressed={shownView === "all"}
                onClick={() => selectView("all")}
                className={`min-h-9 cursor-pointer rounded-[9px] px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus ${
                  shownView === "all" ? "bg-surface text-text-primary shadow-sm" : "text-text-muted hover:text-text-primary"
                }`}
              >
                Timeline
              </button>
            </div>
            {shownView === "day" && (
              <input
                type="date"
                aria-label="Choose schedule date"
                data-testid="schedule-date-picker"
                suppressHydrationWarning
                value={selectedDate}
                onInput={(event) => selectDate(event.currentTarget.value)}
                className="h-9 rounded-[12px] border border-border bg-surface px-2 text-xs font-medium tabular-nums text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
              />
            )}
          </div>
          <div
            data-testid="schedule-actions"
            className="fixed bottom-[calc(20px+env(safe-area-inset-bottom))] right-[calc(20px+env(safe-area-inset-right))] z-20 flex items-center gap-2 md:static md:ml-auto md:z-auto"
          >
            <a
              href="/my/trash"
              aria-label="Open Trash"
              className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-border bg-surface px-3 py-1.5 text-xs font-medium text-text-primary transition-colors hover:bg-shell focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
            >
              <svg viewBox="0 0 24 24" className="h-4 w-4" aria-hidden="true">
                <path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m-8 0l1 12h8l1-12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              Trash
            </a>
            {writesPaused ? (
              <button
                type="button"
                disabled
                aria-label="Add schedule item unavailable while schedule storage is read-only"
                title="Schedule writes are paused until recovery is resolved"
                data-testid="schedule-add"
                className="schedule-add flex h-14 w-14 items-center justify-center rounded-[20px] bg-border text-text-muted shadow-none md:h-11 md:w-11 md:rounded-[14px] md:bg-transparent md:ring-1 md:ring-border"
              >
                <svg viewBox="0 0 24 24" className="h-6 w-6 md:h-5 md:w-5" aria-hidden="true">
                  <path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" />
                </svg>
              </button>
            ) : (
              <a
                href="/my/projects?from=schedule-add"
                aria-label="Add schedule item — choose a project"
                title="Add schedule item — choose a project"
                data-testid="schedule-add"
                className="schedule-add flex h-14 w-14 items-center justify-center rounded-[20px] bg-accent-collaboration text-white shadow-[0_12px_28px_-10px_rgba(11,101,96,.45)] transition-transform duration-150 hover:-translate-y-0.5 active:scale-95 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus md:h-11 md:w-11 md:rounded-[14px] md:bg-transparent md:text-text-muted md:shadow-none md:ring-1 md:ring-border md:translate-y-0 md:hover:translate-y-0 md:hover:bg-surface md:hover:text-text-primary"
              >
                <svg viewBox="0 0 24 24" className="h-6 w-6 md:h-5 md:w-5" aria-hidden="true">
                  <path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" />
                </svg>
              </a>
            )}
          </div>
        </div>

        {notice && (
          <p className="mt-4 rounded-[12px] border border-teal-line bg-teal-soft p-3 text-sm text-accent-collaboration" role="status">
            {notice}
          </p>
        )}

        <section aria-labelledby="schedule-your-heading" className="mt-5">
          <div className="mb-3 flex items-baseline justify-between gap-3">
            <h2 id="schedule-your-heading" className={eyebrow}>
              {shownView === "all" ? "All schedules" : "Your schedule"}
            </h2>
            <span
              data-testid="schedule-count"
              className="text-xs font-medium tabular-nums text-text-muted"
              aria-live="polite"
            >
              {shownView === "all" ? allEntries.length : shownCount} scheduled
            </span>
          </div>

        <div
          role="tablist"
          aria-label="Schedule filters"
          onKeyDown={handleTabKey}
          className="relative grid h-11 grid-cols-3 rounded-[14px] bg-shell p-1"
        >
          <span
            aria-hidden="true"
            className="absolute inset-y-1 left-1 w-[calc((100%-8px)/3)] rounded-[10px] bg-surface shadow-sm transition-transform duration-[220ms] ease-[cubic-bezier(.16,1,.3,1)] motion-reduce:transition-none"
            style={{ transform: `translateX(${TABS.findIndex((entry) => entry.id === tab) * 100}%)` }}
          />
          {TABS.map((entry) => (
            <button
              key={entry.id}
              id={`schedule-tab-${entry.id}`}
              type="button"
              role="tab"
              aria-selected={tab === entry.id}
              aria-controls="schedule-panel"
              onClick={() => setTab(entry.id)}
              className={`relative z-10 cursor-pointer appearance-none rounded-[10px] border-0 bg-transparent text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus ${
                tab === entry.id ? "text-text-primary" : "text-text-muted"
              }`}
            >
              {entry.label}
            </button>
          ))}
        </div>

        <div className={shownView === "day"
          ? "mt-6 md:grid md:grid-cols-[220px_minmax(0,1fr)] md:gap-6 xl:grid-cols-[240px_minmax(0,1fr)]"
          : "mt-6"}>
          {shownView === "day" && (
          <aside className="hidden md:block" aria-label="Routine week">
            <div className="rounded-[20px] bg-shell p-1.5 ring-1 ring-black/5">
              <div className="rounded-2xl bg-surface p-4">
                <h2 className={eyebrow}>This week</h2>
                <div className="mt-3 space-y-1">
                  {weekDays.map(({ day, key }) => {
                    const index = day.getDay();
                    const active = schedule.routines.some((routine) => routine.enabled !== false && routine.days.includes(index));
                    const selected = key === selectedDate;
                    return (
                      <button
                        key={key}
                        type="button"
                        data-testid={`week-day-${key}`}
                        aria-label={`Show schedule for ${longDate(key)}${key === today ? ", today" : ""}`}
                        aria-current={selected ? "date" : undefined}
                        onClick={() => selectDate(key)}
                        className={`flex w-full cursor-pointer items-center justify-between rounded-[10px] px-2 py-1.5 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus ${
                          selected ? "bg-teal-soft text-accent-collaboration" : "text-text-muted hover:bg-shell"
                        }`}
                      >
                        <span className="font-medium">{WEEKDAYS[index]}</span>
                        <span className="tabular-nums">{day.getDate()}</span>
                        <span className="flex items-center gap-1">
                          {key === today && <span className="h-1 w-1 rounded-full bg-orange" aria-hidden="true" />}
                          <span className={`h-1.5 w-1.5 rounded-full ${active ? "bg-accent-collaboration" : "bg-border"}`} aria-hidden="true" />
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </aside>
          )}

          <div className="min-w-0">
            {shownView === "all" ? (
              <section
                role="tabpanel"
                id="schedule-panel"
                aria-labelledby={`schedule-tab-${tab}`}
                aria-label="All schedule entries"
                data-testid="schedule-all-list"
              >
                <div className="mb-3 flex items-baseline justify-between gap-3">
                  <h3 className={eyebrow}>Every active entry</h3>
                  <span className="text-xs tabular-nums text-text-muted">{visibleAllEntries.length} shown</span>
                </div>

                {error && (
                  <div className="rounded-[16px] border border-border bg-surface p-4 text-sm text-text-primary" role="alert">
                    <p>Could not load the schedule: {error}</p>
                    <button
                      type="button"
                      onClick={() => { setLoading(true); setReload((value) => value + 1); }}
                      className="mt-2 rounded-sm border border-border px-2 py-0.5 text-xs cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                    >
                      Retry
                    </button>
                  </div>
                )}

                {!error && loading && <SkeletonCards />}

                {!error && !loading && visibleAllEntries.length === 0 && (
                  <div className="rounded-[16px] border border-border bg-surface p-4 text-sm text-text-muted">
                    {recovery?.state === "corrupt"
                      ? "Schedule data is unavailable while storage recovery is unresolved."
                      : "No schedule entries yet."}
                  </div>
                )}

                {!loading && visibleAllEntries.length > 0 && (
                  <div className="space-y-3">
                    {visibleAllEntries.map((entry, index) => (
                      <div key={entry.id} className="schedule-reveal" style={{ animationDelay: `${Math.min(index, 8) * 40}ms` }}>
                        <AllScheduleCard entry={entry} />
                      </div>
                    ))}
                  </div>
                )}
              </section>
            ) : (
              <>
            <section role="tabpanel" id="schedule-panel" aria-labelledby={`schedule-tab-${tab}`}>
              <div className="mb-3 flex items-baseline justify-between gap-3">
                <h3 className={eyebrow} suppressHydrationWarning>{selectedDate === today ? "Today" : headerDate(selectedDate)}</h3>
                <span className="text-xs tabular-nums text-text-muted">{visibleItems.length} shown</span>
              </div>

              {error && (
                <div className="rounded-[16px] border border-border bg-surface p-4 text-sm text-text-primary" role="alert">
                  <p>Could not load the schedule: {error}</p>
                  <button
                    type="button"
                    onClick={() => { setLoading(true); setReload((value) => value + 1); }}
                    className="mt-2 rounded-sm border border-border px-2 py-0.5 text-xs cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                  >
                    Retry
                  </button>
                </div>
              )}

              {conflict && (
                <div className="mb-3 rounded-[16px] border border-orange bg-orange/10 p-3 text-sm text-orange" role="alert">
                  <p>{conflict}</p>
                  <button
                    type="button"
                    onClick={() => { setConflict(null); setLoading(true); setReload((value) => value + 1); }}
                    className="mt-2 rounded-sm border border-orange/40 px-2 py-0.5 text-xs cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                  >
                    Reload schedule
                  </button>
                </div>
              )}

              {!error && loading && <SkeletonCards />}

              {!error && !loading && visibleItems.length === 0 && (
                <div className="rounded-[16px] border border-border bg-surface p-4 text-sm text-text-muted">
                  {recovery?.state === "corrupt"
                    ? "Schedule data is unavailable while storage recovery is unresolved."
                    : `Nothing scheduled for ${longDate(selectedDate)}.`}
                </div>
              )}

              {!loading && visibleItems.length > 0 && (
                <div className="space-y-3">
                  {visibleItems.map((item, index) => (
                    <div key={item.id} className="schedule-reveal" style={{ animationDelay: `${Math.min(index, 8) * 40}ms` }}>
                      <ScheduleCard
                        item={item}
                        checked={completed.has(item.id)}
                        writesPaused={writesPaused}
                        onToggle={toggleComplete}
                      />
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* The Once tab is about one-off entries, so recurring routines are
                noise there; they stay on All and Routines. */}
            {tab !== "once" && (
            <section className="mt-7" aria-labelledby="schedule-routines-heading">
              <div className="mb-3 flex items-center justify-between gap-3">
                <h3 id="schedule-routines-heading" className={eyebrow}>Your routines</h3>
                <a href="/my/sessions" className="text-xs font-medium text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
                  Manage
                </a>
              </div>

              {schedule.routines.length === 0 ? (
                <p className="text-sm text-text-muted">
                  {recovery?.state === "corrupt"
                    ? "Routines are unavailable while storage recovery is unresolved."
                    : "No recurring jobs yet."}
                </p>
              ) : (
                <div className="space-y-3">
                  {schedule.routines.map((routine) => {
                    const disabled = routine.enabled === false;
                    const titleClass = `text-[15px] font-semibold leading-5${disabled ? " text-text-muted" : ""}`;
                    const detail = routine.endsOn ? `${routine.cadence} · Ends ${shortDate(routine.endsOn)}` : routine.cadence;
                    const detailHref = `/my/schedule/${encodeURIComponent(routine.id)}`;
                    return (
                      <article key={routine.id} data-schedule-id={routine.id} data-source="schedule" className={`schedule-card ${disabled ? "opacity-50" : ""}`}>
                        <div className="flex items-start justify-between gap-4">
                          <div className="min-w-0">
                            <a href={detailHref} className={`${titleClass} hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus`}>
                              {routine.whatToDo}
                            </a>
                            <p className="mt-2 text-xs leading-4 text-text-muted">
                              <span className="font-code tabular-nums">{routine.time}</span> • {detail}
                              {disabled && <span> • Disabled</span>}
                            </p>
                          </div>
                          <div className="flex shrink-0 gap-1.5" aria-label={`Runs on ${routine.days.map((day) => WEEKDAYS[day]).join(", ")}`}>
                            {DAY_LETTERS.map((letter, index) => (
                              <DayPill key={`${routine.id}-${index}`} label={letter ?? ""} active={!disabled && routine.days.includes(index)} today={index === todayWeekday} />
                            ))}
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </section>
            )}
              </>
            )}
          </div>
        </div>
        </section>

        {/* Domain 2: read-only Claude loops. Never merged into the schedule. */}
            <section className="mt-7" aria-labelledby="schedule-loops-heading">
              <div className="mb-3 flex items-center justify-between gap-3">
                <h2 id="schedule-loops-heading" className={eyebrow}>Claude loops</h2>
                <span data-testid="loops-count" className="text-xs tabular-nums text-text-muted" aria-live="polite">{loops.length}</span>
              </div>
              <p className="mb-3 text-xs text-text-muted">Read-only · Claude session memory, not saved to your schedule.</p>
              {loops.length === 0 ? (
                <p className="text-sm text-text-muted">No active Claude loops.</p>
              ) : (
                <div className="space-y-3">
                  {loops.map((loop) => (
                    <article key={loop.id} data-schedule-id={loop.id} data-source={loop.source} data-readonly="true" className="schedule-card">
                      <div className="flex items-baseline gap-3">
                        <time className="font-code text-xs font-medium tabular-nums text-text-muted">{loop.time}</time>
                        <span className="truncate text-[15px] font-semibold leading-5">{loop.title}</span>
                      </div>
                      <p className="mt-2 text-xs text-text-muted">
                        <span className="font-medium text-accent-collaboration">Claude loop</span> · Read-only · {loop.cadence} · <span className="font-code">{loop.cron}</span> · Session {loop.sessionIdOrName}
                      </p>
                    </article>
                  ))}
                </div>
              )}
              {loopsError && (
                <p className="mt-2 text-xs text-orange" role="status">
                  Could not load Claude loops: {loopsError}. Your schedule is still available.
                </p>
              )}
            </section>

            {/* Domain 3: read-only Claude monitors. Never merged into the schedule. */}
            <section className="mt-7" aria-labelledby="schedule-monitors-heading">
              <div className="mb-3 flex items-center justify-between gap-3">
                <h2 id="schedule-monitors-heading" className={eyebrow}>Monitors</h2>
                <span data-testid="monitors-count" className="text-xs tabular-nums text-text-muted" aria-live="polite">{monitors.length}</span>
              </div>
              <p className="mb-3 text-xs text-text-muted">Read-only · Claude session memory, not saved to your schedule.</p>
              {monitors.length === 0 ? (
                <p className="text-sm text-text-muted">No active monitors.</p>
              ) : (
                <div className="space-y-3">
                  {monitors.map((monitor) => (
                    <article key={monitor.id} data-schedule-id={monitor.id} data-source={monitor.source} data-readonly="true" className="schedule-card">
                      <div className="flex items-baseline gap-3">
                        <time className="font-code text-xs font-medium tabular-nums text-text-muted">{monitor.time}</time>
                        <span className="truncate text-[15px] font-semibold leading-5">{monitor.title}</span>
                      </div>
                      <p className="mt-2 text-xs text-text-muted">
                        <span className="font-medium text-orange">Monitor</span> · Read-only · Session {monitor.sessionIdOrName}
                      </p>
                    </article>
                  ))}
                </div>
              )}
              {monitorsError && (
                <p className="mt-2 text-xs text-orange" role="status">
                  Could not load monitors: {monitorsError}. Your schedule is still available.
                </p>
              )}
        </section>
      </main>
    </>
  );
}
