"use client";

import React, { useCallback, useEffect, useState } from "react";
import { cronTime, cronWeekdays } from "../../../../lib/cron";
import ConfirmDialog from "../ConfirmDialog";
import EnabledSwitch from "../EnabledSwitch";
import { WEEKDAYS } from "../../../../lib/schedule-date";
import type { ScheduleEntry } from "../../../../lib/schedule-store";
import { dash, formatDeletedAt } from "../schedule-model";

export type ScheduleRecovery = {
  state: "ok" | "recovered" | "corrupt";
  writesPaused: boolean;
};

export type ScheduleDetailPayload =
  | { success: true; data: { entry: ScheduleEntry; recovery: ScheduleRecovery } }
  | { success?: false; error?: string; data?: { recovery?: ScheduleRecovery } };

interface ScheduleDetailProps {
  id: string;
  initial?: ScheduleDetailPayload | null;
  navigate?: (href: string) => void;
  confirmDelete?: (title: string) => boolean;
}

function cadenceForDays(days: number[], recurring: boolean): string {
  if (!recurring) return "Once";
  if (days.length === 7 || days.length === 0) return "Daily";
  if (days.length === 1) {
    const name = WEEKDAYS[days[0] ?? 0] ?? "";
    return name === "Wednesday" ? "Wednesdays" : name === "Saturday" ? "Saturdays" : `${name}s`;
  }
  return days.map((day) => (WEEKDAYS[day] ?? "").slice(0, 3)).join(", ");
}

function entryRows(entry: ScheduleEntry): Array<[string, React.ReactNode]> {
  const timing = entry.timing;
  const routine = timing.kind === "routine";
  const cron = timing.cron;
  const days = routine ? cronWeekdays(cron) : [];
  const time = cronTime(cron);
  const weekdays = days.length > 0 && days.length < 7
    ? days.map((day) => WEEKDAYS[day] ?? "").join(", ")
    : "-";

  return [
    ["Title", entry.title],
    ["Project", dash(entry.project)],
    ["Kind", routine ? "Routine" : "Once"],
    ["Time", time],
    ["Date", routine ? "-" : dash(entry.endsOn)],
    ["Weekdays", weekdays],
    ["Cadence", cadenceForDays(days, routine)],
    ["Ends On", dash(entry.endsOn)],
    ["Time Zone", dash(timing.timeZone)],
    ["Created At", dash(entry.createdAt)],
    ["Updated At", dash(entry.updatedAt)],
    ["Notes", dash(entry.notes)],
    [
      "Session",
      entry.sessionId ? (
        <a
          href={`/my/session/${encodeURIComponent(entry.sessionId)}`}
          className="text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        >
          {dash(entry.sessionName || entry.sessionId)}
        </a>
      ) : "-",
    ],
  ];
}

// Older schedule links can carry a local clientId as the path id. The store
// keeps a different canonical id, so resolve the alias from the trash list.
// @legacy-keep: saved links predate canonical ids; retired once they age out.
async function findTrashedByClientId(clientId: string): Promise<string | null> {
  try {
    const response = await fetch("/my/api/schedule?trash=1");
    const body = (await response.json().catch(() => null)) as {
      data?: { entries?: Array<{ id?: unknown; clientId?: unknown }> };
    } | null;
    const entries = body?.data?.entries;
    if (!response.ok || !Array.isArray(entries)) return null;
    const match = entries.find((candidate) => candidate.clientId === clientId && typeof candidate.id === "string");
    return match && typeof match.id === "string" ? match.id : null;
  } catch {
    return null;
  }
}

function recoveryMessage(recovery: ScheduleRecovery | undefined): string | null {
  if (!recovery || (recovery.state === "ok" && !recovery.writesPaused)) return null;
  if (recovery.state === "corrupt" || recovery.writesPaused) {
    return "Schedule storage is corrupt — writes are paused until it is resolved. Schedule changes are unavailable.";
  }
  return "Schedule storage was recovered from a backup. Review this item before making changes.";
}

export default function ScheduleDetail({
  id,
  initial = null,
  navigate,
  confirmDelete,
}: ScheduleDetailProps) {
  const [payload, setPayload] = useState<ScheduleDetailPayload | null>(initial);
  const [loading, setLoading] = useState(!initial);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<"delete" | "restore" | "toggle" | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<null | {
    title: string;
    message: React.ReactNode;
    confirmLabel: string;
    onConfirm: () => void;
  }>(null);

  const navigateTo = useCallback((href: string) => {
    if (navigate) navigate(href);
    else window.location.assign(href);
  }, [navigate]);

  const loadDetail = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const activeUrl = `/my/api/schedule?id=${encodeURIComponent(id)}`;
      let response = await fetch(activeUrl);
      let body = (await response.json().catch(() => null)) as ScheduleDetailPayload | null;
      if (response.status === 404) {
        response = await fetch(`${activeUrl}&includeTrashed=1`);
        body = (await response.json().catch(() => null)) as ScheduleDetailPayload | null;
      }
      if (response.status === 404) {
        const canonicalId = await findTrashedByClientId(id);
        if (canonicalId) {
          response = await fetch(`/my/api/schedule?id=${encodeURIComponent(canonicalId)}&includeTrashed=1`);
          body = (await response.json().catch(() => null)) as ScheduleDetailPayload | null;
        }
      }
      setPayload(body);
      setNotFound(response.status === 404);
      if (!response.ok && response.status !== 404) {
        const message = body && "error" in body && typeof body.error === "string" && body.error
          ? body.error
          : "Could not load this schedule item.";
        setError(message);
      }
    } catch (cause) {
      setPayload(null);
      setNotFound(false);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    if (initial) {
      setPayload(initial);
      setNotFound(false);
      setLoading(false);
      return;
    }
    void loadDetail();
  }, [initial, loadDetail]);

  const entry = payload?.success === true ? payload.data.entry : null;
  const isTrashed = entry !== null && entry.deletedAt !== null;
  const recovery = payload?.data?.recovery;
  const banner = recoveryMessage(recovery);

  const performDelete = async () => {
    if (!entry) return;
    setBusyAction("delete");
    setError(null);
    try {
      const url = `/my/api/schedule?id=${encodeURIComponent(entry.id)}&expectedUpdatedAt=${encodeURIComponent(entry.updatedAt)}`
        + (isTrashed ? "&permanent=1" : "");
      const response = await fetch(url, { method: "DELETE" });
      if (response.status === 409) {
        setNotice("This item changed on the server. The latest version was loaded; review before deleting.");
        await loadDetail();
        return;
      }
      const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
      if (!response.ok) {
        setError(typeof body?.error === "string" && body.error ? body.error : "Could not delete this schedule item.");
        return;
      }
      navigateTo(isTrashed ? "/my/schedule/trash" : "/my/schedule");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteWithConfirm = async () => {
    if (!entry) return;
    if (confirmDelete) {
      const message = isTrashed
        ? `Permanently delete "${entry.title}" from Trash? This cannot be undone.`
        : `Move "${entry.title}" to Trash? You can restore it later.`;
      if (!confirmDelete(message)) return;
      await performDelete();
      return;
    }
    setConfirmDialog({
      title: isTrashed ? "Permanently delete item?" : "Move to Trash?",
      message: (
        <>
          <p>
            {isTrashed ? "Permanently delete " : "Move "}<strong>{entry.title}</strong>
            {isTrashed ? " from Trash?" : " to Trash?"}
          </p>
          <p className="mt-2 text-text-muted">
            {isTrashed ? "This cannot be undone." : "You can restore it later."}
          </p>
        </>
      ),
      confirmLabel: isTrashed ? "Delete permanently" : "Move to trash",
      onConfirm: () => {
        setConfirmDialog(null);
        void performDelete();
      },
    });
  };

  const handleRestore = async () => {
    if (!entry) return;
    setBusyAction("restore");
    setError(null);
    try {
      const response = await fetch("/my/api/schedule", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: entry.id,
          expectedUpdatedAt: entry.updatedAt,
          patch: { restore: true },
        }),
      });
      if (response.status === 409) {
        setNotice("This item changed on the server. The latest version was loaded; review before restoring.");
        await loadDetail();
        return;
      }
      const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
      if (!response.ok) {
        setError(typeof body?.error === "string" && body.error ? body.error : "Could not restore this schedule item.");
        return;
      }
      navigateTo(`/my/schedule/${encodeURIComponent(entry.id)}`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleEnabled = async () => {
    if (!entry || entry.deletedAt !== null) return;
    setBusyAction("toggle");
    setError(null);
    try {
      const response = await fetch("/my/api/schedule", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: entry.id,
          expectedUpdatedAt: entry.updatedAt,
          patch: { enabled: !entry.enabled },
        }),
      });
      if (response.status === 409) {
        setNotice("This item changed on the server. The latest version was loaded; review before changing it.");
        await loadDetail();
        return;
      }
      const body = (await response.json().catch(() => null)) as { data?: ScheduleEntry; error?: unknown } | null;
      if (!response.ok) {
        setError(typeof body?.error === "string" && body.error ? body.error : "Could not update this schedule item.");
        return;
      }
      if (!body?.data) {
        await loadDetail();
        return;
      }
      const updated = body.data;
      setPayload((current) =>
        current?.success === true ? { success: true, data: { ...current.data, entry: updated } } : current);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const breadcrumbTitle = entry?.title || id || "Schedule item";

  return (
    <main className="schedule-page mx-auto w-full max-w-[440px] px-5 pb-16 pt-5 md:max-w-[720px]" data-testid="schedule-detail">
      <nav aria-label="Breadcrumb" className="flex flex-wrap items-center gap-2">
        <a href="/" className="text-xs text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">Home</a>
        <span className="text-text-muted" aria-hidden="true">/</span>
        <a href="/my/schedule" className="text-xs text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">Schedule</a>
        <span className="text-text-muted" aria-hidden="true">/</span>
        <span className="truncate text-xs font-medium text-text-muted">{breadcrumbTitle}</span>
      </nav>

      {loading && !entry && (
        <p className="mt-6 text-sm text-text-muted" role="status">Loading schedule item…</p>
      )}

      {notFound && (
        <div className="mt-6 rounded-[16px] border border-border bg-surface p-4" role="status">
          <h1 className="text-xl font-semibold font-display text-text-primary">Schedule item not found</h1>
          <p className="mt-2 text-sm text-text-muted">It may have been deleted or is no longer available.</p>
          <a href="/my/schedule" className="mt-3 inline-flex text-sm text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">Back to Schedule</a>
        </div>
      )}

      {error && (
        <p className="mt-4 rounded-[12px] border border-orange bg-orange/10 p-3 text-sm text-orange" role="alert">{error}</p>
      )}

      {isTrashed && (
        <div
          className="mt-4 rounded-[12px] border border-border bg-shell p-3 text-sm text-text-primary"
          role="status"
          aria-label="In Trash"
          data-testid="schedule-detail-trash"
        >
          <p className="font-medium">In Trash</p>
          <p className="mt-1 text-text-muted">
            Deleted:{" "}
            <time dateTime={typeof entry?.deletedAt === "string" ? entry.deletedAt : undefined} title={typeof entry?.deletedAt === "string" ? entry.deletedAt : undefined}>
              {formatDeletedAt(entry?.deletedAt)}
            </time>
          </p>
        </div>
      )}

      {notice && (
        <p className="mt-4 rounded-[12px] border border-teal-line bg-teal-soft p-3 text-sm text-accent-collaboration" role="status">{notice}</p>
      )}

      {banner && (
        <p className="mt-4 rounded-[12px] border border-orange bg-orange/10 p-3 text-sm text-orange" role="alert" data-testid="schedule-detail-recovery">{banner}</p>
      )}

      {entry && (
        <section className="mt-5 rounded-[16px] border border-border bg-surface p-4">
          <h1 className="text-2xl font-semibold font-display text-text-primary">{entry.title}</h1>
          {!isTrashed && (
            <div className="mt-4 flex items-center justify-between rounded-[12px] border border-border bg-shell px-3 py-2">
              <span id="schedule-detail-enabled-label" className="text-sm font-medium text-text-primary">Enabled</span>
              <EnabledSwitch
                enabled={entry.enabled}
                onToggle={() => { void handleToggleEnabled(); }}
                disabled={busyAction !== null || Boolean(recovery?.writesPaused)}
                labelledBy="schedule-detail-enabled-label"
                testId="schedule-detail-enabled-switch"
              />
            </div>
          )}
          <dl className="mt-4 grid grid-cols-[minmax(96px,auto)_1fr] gap-x-4 gap-y-2 text-sm">
            {entryRows(entry).map(([label, value]) => (
              <React.Fragment key={label}>
                <dt className="font-medium uppercase tracking-[0.08em] text-text-muted">{label}</dt>
                <dd className="min-w-0 break-words text-text-primary">{value}</dd>
              </React.Fragment>
            ))}
          </dl>
          <div className="mt-5 flex flex-wrap items-center gap-3">
            {isTrashed ? (
              <>
                <button
                  type="button"
                  onClick={() => { void handleRestore(); }}
                  disabled={busyAction !== null || Boolean(recovery?.writesPaused)}
                  className="cursor-pointer rounded-[12px] border border-teal-line px-3 py-2 text-sm font-medium text-accent-collaboration disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busyAction === "restore" ? "Restoring…" : "Restore"}
                </button>
                <button
                  type="button"
                  onClick={() => { void handleDeleteWithConfirm(); }}
                  disabled={busyAction !== null || Boolean(recovery?.writesPaused)}
                  className="cursor-pointer rounded-[12px] border border-orange px-3 py-2 text-sm font-medium text-orange disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busyAction === "delete" ? "Deleting…" : "Delete permanently"}
                </button>
                <a href="/my/schedule/trash" className="text-sm text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">Back to Trash</a>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => { void handleDeleteWithConfirm(); }}
                  disabled={busyAction !== null || Boolean(recovery?.writesPaused)}
                  className="cursor-pointer rounded-[12px] border border-orange px-3 py-2 text-sm font-medium text-orange disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busyAction === "delete" ? "Moving…" : "Move to trash"}
                </button>
                <a href="/my/schedule" className="text-sm text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">Back to Schedule</a>
              </>
            )}
          </div>
        </section>
      )}

      <ConfirmDialog
        open={confirmDialog !== null}
        title={confirmDialog?.title ?? ""}
        message={confirmDialog?.message ?? null}
        confirmLabel={confirmDialog?.confirmLabel ?? "Confirm"}
        danger
        onConfirm={() => {
          const action = confirmDialog?.onConfirm;
          if (action) action();
        }}
        onCancel={() => setConfirmDialog(null)}
      />
    </main>
  );
}
