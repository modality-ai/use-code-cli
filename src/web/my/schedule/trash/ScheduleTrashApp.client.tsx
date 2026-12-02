"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { cronTime, cronWeekdays } from "../../../../lib/cron";
import { WEEKDAYS } from "../../../../lib/schedule-date";
import type { ScheduleEntry } from "../../../../lib/schedule-store";
import ConfirmDialog from "../ConfirmDialog";
import { dash, formatDeletedAt } from "../schedule-model";

type ScheduleRecovery = { state: "ok" | "recovered" | "corrupt"; writesPaused: boolean };

export type ScheduleTrashPayload =
  | { success: true; data: { entries: ScheduleEntry[]; count: number; recovery: ScheduleRecovery } }
  | { success?: false; error?: string; data?: { recovery?: ScheduleRecovery } };

interface ScheduleTrashProps {
  initial?: ScheduleTrashPayload | null;
  navigate?: (href: string) => void;
  confirmAction?: (message: string) => boolean;
}

interface RequestResult {
  ok: boolean;
  status: number;
  body: { error?: unknown; data?: unknown; success?: unknown } | null;
}

async function request(url: string, init?: RequestInit): Promise<RequestResult> {
  const response = await fetch(url, init);
  const body = (await response.json().catch(() => null)) as RequestResult["body"];
  return { ok: response.ok, status: response.status, body };
}

function errorMessage(body: RequestResult["body"], status: number, fallback: string): string {
  return typeof body?.error === "string" && body.error ? body.error : `${fallback} (${status})`;
}

function whenFor(entry: ScheduleEntry): string {
  if (entry.timing.kind === "routine") {
    const days = cronWeekdays(entry.timing.cron);
    const weekdays = days.map((day) => WEEKDAYS[day]?.slice(0, 3)).filter(Boolean).join(", ");
    return `${cronTime(entry.timing.cron)}${weekdays ? ` · ${weekdays}` : ""}`;
  }
  return entry.endsOn ? `${entry.endsOn} ${cronTime(entry.timing.cron)}` : "-";
}

function recoveryMessage(recovery: ScheduleRecovery | null): string | null {
  if (!recovery || (recovery.state === "ok" && !recovery.writesPaused)) return null;
  if (recovery.state === "corrupt" || recovery.writesPaused) {
    return "Schedule storage is corrupt — writes are paused until it is resolved. Restore and delete actions are unavailable.";
  }
  return "Schedule storage was recovered from a backup. Review trashed items before making changes.";
}

export default function ScheduleTrashApp({ initial = null, navigate, confirmAction }: ScheduleTrashProps) {
  const [entries, setEntries] = useState<ScheduleEntry[]>(() =>
    initial?.success === true && Array.isArray(initial.data.entries) ? initial.data.entries : [],
  );
  const [count, setCount] = useState(() => (initial?.success === true ? initial.data.count : 0));
  const [recovery, setRecovery] = useState<ScheduleRecovery | null>(() =>
    initial?.data?.recovery ?? null,
  );
  const [loading, setLoading] = useState(initial === null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [emptying, setEmptying] = useState(false);
  const [confirmDialog, setConfirmDialog] = useState<null | {
    title: string;
    message: React.ReactNode;
    confirmLabel: string;
    onConfirm: () => void;
  }>(null);
  const [pendingFocus, setPendingFocus] = useState<"first-row" | "empty-state" | null>(null);
  const emptyStateRef = useRef<HTMLDivElement>(null);

  const navigateTo = useCallback((href: string) => {
    if (navigate) navigate(href);
    else window.location.assign(href);
  }, [navigate]);

  const loadTrash = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await request("/my/api/schedule?trash=1");
      const data = result.body?.data as { entries?: unknown; count?: unknown; recovery?: ScheduleRecovery } | undefined;
      if (!result.ok || result.body?.success !== true || !data) {
        throw new Error(errorMessage(result.body, result.status, "Could not load trash"));
      }
      setEntries(Array.isArray(data.entries) ? data.entries as ScheduleEntry[] : []);
      setCount(typeof data.count === "number" ? data.count : Array.isArray(data.entries) ? data.entries.length : 0);
      setRecovery(data.recovery ?? null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initial) return;
    void loadTrash();
  }, [initial, loadTrash, reload]);

  useEffect(() => {
    if (loading) return;
    if (pendingFocus === "empty-state") {
      emptyStateRef.current?.focus();
      setPendingFocus(null);
    } else if (pendingFocus === "first-row") {
      const button = document.querySelector<HTMLButtonElement>('[data-testid="trash-entry"] button');
      button?.focus();
      setPendingFocus(null);
    }
  }, [entries, loading, pendingFocus]);

  const writesPaused = recovery?.writesPaused === true;
  const banner = recoveryMessage(recovery);

  const restore = async (entry: ScheduleEntry) => {
    setBusyId(entry.id);
    setError(null);
    setNotice(null);
    try {
      const result = await request("/my/api/schedule", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: entry.id,
          expectedUpdatedAt: entry.updatedAt,
          patch: { restore: true },
        }),
      });
      if (result.status === 409) {
        setNotice("This item changed on the server. The latest version was loaded; review before restoring.");
        setReload((value) => value + 1);
        return;
      }
      if (!result.ok) {
        setError(errorMessage(result.body, result.status, "Could not restore this item"));
        return;
      }
      setNotice(`Restored "${entry.whatToDo}" to your schedule.`);
      setReload((value) => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  };

  const performDeletePermanently = async (entry: ScheduleEntry) => {
    setBusyId(entry.id);
    setError(null);
    setNotice(null);
    try {
      const result = await request(
        `/my/api/schedule?id=${encodeURIComponent(entry.id)}&expectedUpdatedAt=${encodeURIComponent(entry.updatedAt)}&permanent=1`,
        { method: "DELETE" },
      );
      if (result.status === 409) {
        setNotice("This item changed on the server. The latest version was loaded; review before deleting.");
        setReload((value) => value + 1);
        return;
      }
      if (!result.ok) {
        setError(errorMessage(result.body, result.status, "Could not permanently delete this item"));
        return;
      }
      setNotice(`Permanently deleted "${entry.whatToDo}".`);
      setPendingFocus(entries.length <= 1 ? "empty-state" : "first-row");
      setReload((value) => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  };

  const deletePermanently = (entry: ScheduleEntry) => {
    const message = `Permanently delete "${entry.whatToDo}" from Trash? This cannot be undone.`;
    if (confirmAction) {
      if (!confirmAction(message)) return;
      void performDeletePermanently(entry);
      return;
    }
    setConfirmDialog({
      title: "Permanently delete item?",
      message: (
        <>
          <p>
            Permanently delete <strong>{entry.whatToDo}</strong> from Trash?
          </p>
          <p className="mt-2 text-text-muted">This cannot be undone.</p>
        </>
      ),
      confirmLabel: "Delete permanently",
      onConfirm: () => {
        setConfirmDialog(null);
        void performDeletePermanently(entry);
      },
    });
  };

  const performEmptyTrash = async () => {
    setEmptying(true);
    setError(null);
    setNotice(null);
    try {
      const result = await request("/my/api/schedule?trash=1", { method: "DELETE" });
      if (!result.ok) {
        setError(errorMessage(result.body, result.status, "Could not empty trash"));
        return;
      }
      setNotice("Trash was emptied.");
      setPendingFocus("empty-state");
      setReload((value) => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setEmptying(false);
    }
  };

  const emptyTrash = () => {
    const message = `Permanently delete ${count} item${count === 1 ? "" : "s"} from Trash? This cannot be undone.`;
    if (confirmAction) {
      if (!confirmAction(message)) return;
      void performEmptyTrash();
      return;
    }
    setConfirmDialog({
      title: "Empty Trash?",
      message: (
        <>
          <p>
            Permanently delete <strong>{count}</strong> item{count === 1 ? "" : "s"} from Trash?
          </p>
          <p className="mt-2 text-text-muted">This cannot be undone.</p>
        </>
      ),
      confirmLabel: "Empty trash",
      onConfirm: () => {
        setConfirmDialog(null);
        void performEmptyTrash();
      },
    });
  };

  return (
    <main className="schedule-page mx-auto w-full max-w-[440px] px-5 pb-16 pt-5 md:max-w-[880px]" data-testid="schedule-trash">
      <nav aria-label="Breadcrumb" className="mb-4 flex flex-wrap items-center gap-2">
        <a href="/" className="text-xs text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">Home</a>
        <span className="text-text-muted" aria-hidden="true">/</span>
        <a href="/my/schedule" className="text-xs text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">Schedule</a>
        <span className="text-text-muted" aria-hidden="true">/</span>
        <h1 className="text-[28px] font-semibold leading-8 tracking-[-0.02em] font-display text-balance text-text-primary">Trash</h1>
      </nav>

      {banner && (
        <p className="mt-3 rounded-[12px] border border-orange bg-orange/10 p-3 text-sm text-orange" role="alert" data-testid="trash-recovery">{banner}</p>
      )}
      {error && (
        <p className="mt-3 rounded-[12px] border border-orange bg-orange/10 p-3 text-sm text-orange" role="alert">{error}</p>
      )}
      {notice && (
        <p className="mt-3 rounded-[12px] border border-teal-line bg-teal-soft p-3 text-sm text-accent-collaboration" role="status">{notice}</p>
      )}

      <div className="mt-5 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm text-text-muted">
          Deleted schedule items can be restored until they are removed permanently.
        </p>
        <div className="flex items-center gap-3">
          <span className="text-xs font-medium tabular-nums text-text-muted" aria-live="polite">{count} in trash</span>
          <button
            type="button"
            onClick={emptyTrash}
            disabled={writesPaused || emptying || entries.length === 0}
            className="shrink-0 cursor-pointer rounded-[12px] border border-orange px-3 py-2 text-sm font-medium text-orange disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
          >
            {emptying ? "Emptying…" : "Empty trash"}
          </button>
        </div>
      </div>

      {loading && <p className="mt-6 text-sm text-text-muted" role="status">Loading trash…</p>}

      {!loading && entries.length === 0 && (
        <div ref={emptyStateRef} tabIndex={-1} className="mt-6 rounded-[16px] border border-border bg-surface p-4 text-sm text-text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus" data-testid="trash-empty-state">
          Trash is empty.
        </div>
      )}

      {entries.length > 0 && (
        <section aria-label="Trashed schedule items" className="mt-6 space-y-3">
          {entries.map((entry) => {
            const rowBusy = busyId === entry.id;
            const disabled = writesPaused || rowBusy || emptying;
            return (
              <article key={entry.id} data-testid="trash-entry" data-schedule-id={entry.id} className="schedule-card">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <a
                      href={`/my/schedule/${encodeURIComponent(entry.id)}`}
                      className="text-[15px] font-semibold leading-5 text-text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                      title={entry.whatToDo}
                    >
                      {entry.whatToDo}
                    </a>
                    <dl className="mt-2 grid grid-cols-[minmax(88px,auto)_1fr] gap-x-3 gap-y-1 text-xs text-text-muted">
                      <dt className="font-medium">Project</dt>
                      <dd className="min-w-0 break-words">{dash(entry.project)}</dd>
                      <dt className="font-medium">Deleted</dt>
                      <dd>
                        <time dateTime={typeof entry.deletedAt === "string" ? entry.deletedAt : undefined} title={typeof entry.deletedAt === "string" ? entry.deletedAt : undefined}>
                          {formatDeletedAt(entry.deletedAt)}
                        </time>
                      </dd>
                      <dt className="font-medium">When</dt>
                      <dd className="min-w-0 break-words">{whenFor(entry)}</dd>
                    </dl>
                  </div>
                  <div className="flex shrink-0 gap-2">
                    <button
                      type="button"
                      onClick={() => { void restore(entry); }}
                      disabled={disabled}
                      className="cursor-pointer rounded-[12px] border border-teal-line px-3 py-2 text-sm font-medium text-accent-collaboration disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                    >
                      {rowBusy ? "Working…" : "Restore"}
                    </button>
                    <button
                      type="button"
                      onClick={() => { void deletePermanently(entry); }}
                      disabled={disabled}
                      className="cursor-pointer rounded-[12px] border border-orange px-3 py-2 text-sm font-medium text-orange disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                    >
                      Delete permanently
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </section>
      )}

      <p className="mt-6 text-sm">
        <a href="/my/schedule" className="text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
          Back to Schedule
        </a>
      </p>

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
