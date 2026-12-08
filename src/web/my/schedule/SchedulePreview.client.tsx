"use client";

import React from "react";
import { DAY_LETTERS, monthAbbrev, WEEKDAYS } from "../../../lib/schedule-date";
import { eyebrow } from "./schedule-model";

export interface SchedulePreviewProps {
  summary: string;
  runs: Date[];
  expression: string;
  emptyLabel?: string;
  routine?: boolean;
  days?: number[];
  enabled?: boolean;
  ends?: string;
  endsOn?: string;
}

export function formatRun(date: Date): string {
  const weekday = WEEKDAYS[date.getDay()]?.slice(0, 3) ?? "";
  const month = monthAbbrev(date.getMonth());
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${weekday} ${date.getDate()} ${month} • ${hours}:${minutes}`;
}

function DayPills({ days }: { days: number[] }) {
  const active = new Set(days);
  return (
    <div className="mt-2 flex gap-1.5">
      {DAY_LETTERS.map((letter, index) => {
        const isActive = active.has(index);
        return (
          <span
            key={index}
            data-day={index}
            data-active={isActive ? "true" : "false"}
            title={WEEKDAYS[index]}
            aria-hidden="true"
            className={`rounded-pill flex h-7 w-7 items-center justify-center border text-[11px] font-medium ${
              isActive
                ? "border-teal-line bg-teal-soft text-accent-collaboration"
                : "border-border bg-surface text-text-muted"
            }`}
          >
            {letter}
          </span>
        );
      })}
    </div>
  );
}

function RunsList({
  runs,
  emptyLabel,
}: {
  runs: Date[];
  emptyLabel?: string;
}) {
  return (
    <ul className="text-text-muted mt-2 space-y-1 text-xs tabular-nums">
      {runs.length === 0 ? (
        <li>{emptyLabel ?? "No upcoming runs in the next 2 years"}</li>
      ) : (
        runs.map((run) => <li key={run.toISOString()}>{formatRun(run)}</li>)
      )}
    </ul>
  );
}

export function SchedulePreview({
  summary,
  runs,
  expression,
  emptyLabel,
  routine = false,
  days = [],
  enabled = true,
  ends = "Never",
  endsOn,
}: SchedulePreviewProps) {
  const endsLabel = ends === "On a date" && endsOn ? `Ends ${endsOn}` : "No end";
  return (
    <section
      className="bg-shell mt-5 rounded-[16px] p-1.5 ring-1 ring-black/5"
      aria-label="Schedule preview"
    >
      <div className="bg-surface rounded-[12px] p-4">
        <p className="text-text-primary flex items-start gap-2 text-sm font-medium">
          <svg
            viewBox="0 0 16 16"
            className="text-accent-collaboration mt-0.5 h-4 w-4 shrink-0"
            aria-hidden="true"
          >
            <path
              d="M3 8.5l3 3 7-7"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span aria-live="polite">{summary}</span>
        </p>
        {routine ? (
          <>
            <h3 className={`${eyebrow} mt-4`}>Crond job</h3>
            <div
              data-testid="crond-job"
              className="bg-shell mt-2 rounded-[10px] px-3 py-2 ring-1 ring-black/5"
            >
              <code className="font-code text-text-primary text-xs tabular-nums">
                {expression}
              </code>
            </div>
            <div data-testid="routine-preview" className="mt-4">
              <h3 className={eyebrow}>Routine</h3>
              <DayPills days={days} />
              <span className="sr-only">
                Runs on{" "}
                {days.length === 0
                  ? "no days"
                  : days.map((day) => WEEKDAYS[day]).join(", ")}
              </span>
              <h3 className={`${eyebrow} mt-3`}>Next runs</h3>
              <RunsList runs={runs} emptyLabel={emptyLabel} />
              <div className="mt-3 flex flex-wrap gap-1.5 text-[11px] font-medium">
                <span
                  className={`rounded-pill border px-2 py-0.5 ${
                    enabled
                      ? "border-teal-line bg-teal-soft text-accent-collaboration"
                      : "border-border bg-surface text-text-muted"
                  }`}
                >
                  {enabled ? "Enabled" : "Disabled"}
                </span>
                <span
                  className={`rounded-pill border px-2 py-0.5 ${
                    endsLabel === "No end"
                      ? "border-border bg-surface text-text-muted"
                      : "border-teal-line bg-teal-soft text-accent-collaboration"
                  }`}
                >
                  {endsLabel}
                </span>
              </div>
            </div>
          </>
        ) : (
          <>
            <h3 className={`${eyebrow} mt-4`}>Next runs</h3>
            <RunsList runs={runs} emptyLabel={emptyLabel} />
            <div className="border-border mt-4 flex items-center justify-between gap-3 border-t pt-3 text-xs">
              <span className="text-text-muted">Cron equivalent</span>
              <code className="font-code text-text-primary tabular-nums">
                {expression}
              </code>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
