"use client";

import React, { useCallback, useEffect, useState } from "react";
import Breadcrumb from "../../../lib/ui/molecules/Breadcrumb";
import { useHerePath, useReturnPoint } from "../../../lib/web/return-point";
import ConfirmDialog from "../schedule/ConfirmDialog";
import ScheduleTrashApp, { type ScheduleTrashSummary } from "../schedule/trash/ScheduleTrashApp.client";
import {
  formatCreatedAt,
  truncateBody,
  type InboxItem,
  type InboxListResponse,
} from "../inbox-model";

interface TrashFetchResult<T> {
  ok: boolean;
  status: number;
  body: T | null;
  error: string | null;
}

const SCHEDULE_EMPTY: ScheduleTrashSummary = { count: 0, loading: true, writesPaused: false };

const readError = (body: unknown, status: number, fallback: string): string => {
  if (body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string") {
    const message = (body as { error: string }).error.trim();
    if (message) return message;
  }
  return `${fallback} (${status})`;
};

async function requestJson<T>(url: string, init?: RequestInit): Promise<TrashFetchResult<T>> {
  try {
    const response = await fetch(url, init);
    const body = (await response.json().catch(() => null)) as T | null;
    return {
      ok: response.ok,
      status: response.status,
      body,
      error: response.ok ? null : readError(body, response.status, "Request failed"),
    };
  } catch (cause) {
    return { ok: false, status: 0, body: null, error: cause instanceof Error ? cause.message : String(cause) };
  }
}

export default function TrashPageClient() {
  const here = useHerePath("/my/trash");
  useReturnPoint(here, "Trash");
  const [scheduleSummary, setScheduleSummary] = useState<ScheduleTrashSummary>(SCHEDULE_EMPTY);
  const [scheduleReloadToken, setScheduleReloadToken] = useState(0);

  const [items, setItems] = useState<InboxItem[]>([]);
  const [counts, setCounts] = useState({ totalTrash: 0, totalActive: 0, unreadCount: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [emptying, setEmptying] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const loadNotifications = useCallback(async (active?: () => boolean) => {
    const isActive = active ?? (() => true);
    if (isActive()) setLoading(true);
    if (isActive()) setError(null);
    try {
      const result = await requestJson<{ success?: boolean; data?: InboxListResponse; error?: string }>(
        "/my/api/push/inbox?status=trash&limit=50",
      );
      if (!result.ok || result.body?.success !== true || !result.body.data) {
        throw new Error(result.error ?? readError(result.body, result.status, "Could not load notification trash"));
      }
      const data = result.body.data;
      if (!isActive()) return;
      setItems(Array.isArray(data.items) ? data.items : []);
      setCounts({
        totalTrash: Number(data.totalTrash ?? 0),
        totalActive: Number(data.totalActive ?? 0),
        unreadCount: Number(data.unreadCount ?? 0),
      });
    } catch (cause) {
      if (isActive()) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (isActive()) setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const active = () => !cancelled;
    void loadNotifications(active);
    return () => { cancelled = true; };
  }, [loadNotifications]);

  const refreshBoth = useCallback(async () => {
    setScheduleReloadToken((value) => value + 1);
    await loadNotifications();
  }, [loadNotifications]);

  const restoreNotification = async (item: InboxItem) => {
    setBusyId(item.id);
    setError(null);
    setNotice(null);
    try {
      const result = await requestJson<{ success?: boolean; error?: string }>("/my/api/push/inbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "restore", ids: [item.id] }),
      });
      if (!result.ok || result.body?.success !== true) {
        throw new Error(result.error ?? readError(result.body, result.status, "Could not restore notification"));
      }
      setNotice(`Restored notification "${item.title || "Notification"}" to inbox.`);
      await loadNotifications();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  };

  const emptyBoth = async () => {
    setConfirmOpen(false);
    setEmptying(true);
    setError(null);
    setNotice(null);
    const [scheduleResult, notificationResult] = await Promise.all([
      requestJson<{ success?: boolean; error?: string; data?: { removed?: number } }>("/my/api/schedule?trash=1", { method: "DELETE" }),
      requestJson<{ success?: boolean; error?: string; data?: { removed?: number } }>("/my/api/push/inbox?trash=1", { method: "DELETE" }),
    ]);

    const failures: string[] = [];
    if (!scheduleResult.ok || scheduleResult.body?.success !== true) {
      failures.push(`Schedule trash: ${scheduleResult.error ?? readError(scheduleResult.body, scheduleResult.status, "Could not empty schedule trash")}`);
    }
    if (!notificationResult.ok || notificationResult.body?.success !== true) {
      failures.push(`Notification trash: ${notificationResult.error ?? readError(notificationResult.body, notificationResult.status, "Could not empty notification trash")}`);
    }

    await refreshBoth();

    if (failures.length > 0) {
      const prefix = failures.length === 2
        ? "Could not empty trash."
        : "Trash was only partially emptied.";
      setError(`${prefix} ${failures.join(" ")} Refresh completed; review the lists below and retry.`);
    } else {
      setNotice("Trash was emptied. Schedule trash and notification trash were permanently removed. Active inbox notifications were not changed.");
    }
    setEmptying(false);
  };

  const canEmpty = !emptying && !scheduleSummary.loading && !loading && !scheduleSummary.writesPaused
    && (scheduleSummary.count > 0 || counts.totalTrash > 0);

  return (
    // #root (src/web/layout.tsx) owns the page column and padding; no extra inset so the layout matches /my/sessions.
    <main className="schedule-page w-full pb-16" data-testid="trash-page">
      <Breadcrumb
        className="mb-4 flex flex-wrap items-center gap-2"
        currentClassName="text-2xl font-semibold font-display"
        returnFor={here}
        items={[
          { label: "Home", href: "/" },
          { label: "Trash" },
        ]}
      />

      <p className="text-sm text-text-muted">
        Deleted schedule items and notifications can be restored from here. Empty trash permanently removes both trash stores and does not affect active inbox notifications.
      </p>

      {error && (
        <p className="mt-3 rounded-[12px] border border-orange bg-orange/10 p-3 text-sm text-orange" role="alert" data-testid="trash-page-error">{error}</p>
      )}
      {notice && (
        <p className="mt-3 rounded-[12px] border border-teal-line bg-teal-soft p-3 text-sm text-accent-collaboration" role="status" data-testid="trash-page-notice">{notice}</p>
      )}

      <div className="mt-5 flex flex-col gap-3 rounded-[16px] border border-border bg-surface p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="text-sm text-text-muted">
          <p><span className="font-medium text-text-primary">{scheduleSummary.loading ? "…" : scheduleSummary.count}</span> schedule item{scheduleSummary.count === 1 ? "" : "s"} in trash</p>
          <p className="mt-1"><span className="font-medium text-text-primary">{loading ? "…" : counts.totalTrash}</span> notification{counts.totalTrash === 1 ? "" : "s"} in trash</p>
        </div>
        <button
          type="button"
          onClick={() => setConfirmOpen(true)}
          disabled={!canEmpty}
          className="shrink-0 cursor-pointer rounded-[12px] border border-orange px-3 py-2 text-sm font-medium text-orange disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
          data-testid="empty-all-trash"
        >
          {emptying ? "Emptying…" : "Empty trash"}
        </button>
      </div>

      <div className="mt-8 space-y-10">
        <ScheduleTrashApp
          showEmptyTrash={false}
          reloadToken={scheduleReloadToken}
          onSummary={setScheduleSummary}
        />

        <section aria-labelledby="notification-trash-heading" data-testid="notification-trash">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <h2 id="notification-trash-heading" className="text-[22px] font-semibold leading-7 tracking-[-0.01em] font-display text-balance text-text-primary">Notification Trash</h2>
            <span className="text-xs font-medium tabular-nums text-text-muted" aria-live="polite">{counts.totalTrash} in trash</span>
          </div>

          <p className="text-sm text-text-muted">
            Deleted notifications stay here until you restore them or empty trash. Restoring returns a notification to the inbox.
          </p>

          {loading && <p className="mt-4 text-sm text-text-muted" role="status">Loading notification trash…</p>}

          {!loading && items.length === 0 && (
            <div className="mt-4 rounded-[16px] border border-border bg-surface p-4 text-sm text-text-muted" data-testid="notification-trash-empty">
              Notification trash is empty.
            </div>
          )}

          {items.length > 0 && (
            <ul className="mt-4 space-y-3" aria-label="Trashed notifications">
              {items.map((item) => {
                const rowBusy = busyId === item.id;
                const body = item.body ?? "";
                const shownBody = truncateBody(body);
                return (
                  <li key={item.id} data-testid="notification-trash-entry" className="schedule-card">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-[15px] font-semibold leading-5 text-text-primary">{item.title || "Notification"}</p>
                        {body && <p className="mt-1 text-sm text-text-muted whitespace-pre-wrap break-words">{shownBody}</p>}
                        <dl className="mt-2 grid grid-cols-[minmax(88px,auto)_1fr] gap-x-3 gap-y-1 text-xs text-text-muted">
                          <dt className="font-medium">Source</dt>
                          <dd className="min-w-0 break-words">{item.source || "unknown"}</dd>
                          <dt className="font-medium">Created</dt>
                          <dd><time dateTime={new Date(item.createdAt).toISOString()} title={new Date(item.createdAt).toISOString()}>{formatCreatedAt(item.createdAt)}</time></dd>
                          <dt className="font-medium">Deleted</dt>
                          <dd><time dateTime={typeof item.deletedAt === "number" ? new Date(item.deletedAt).toISOString() : undefined}>{typeof item.deletedAt === "number" ? formatCreatedAt(item.deletedAt) : "-"}</time></dd>
                        </dl>
                      </div>
                      <div className="flex shrink-0 gap-2">
                        <button
                          type="button"
                          onClick={() => { void restoreNotification(item); }}
                          disabled={rowBusy || emptying}
                          className="cursor-pointer rounded-[12px] border border-teal-line px-3 py-2 text-sm font-medium text-accent-collaboration disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                        >
                          {rowBusy ? "Working…" : "Restore"}
                        </button>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>

      <p className="mt-8 text-sm flex gap-4 flex-wrap">
        <a href="/my/schedule" className="text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">Go to Schedule</a>
        <a href="/my/notifications" className="text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">Go to Notifications</a>
      </p>

      <ConfirmDialog
        open={confirmOpen}
        title="Empty Trash?"
        message={(
          <>
            <p>
              Permanently delete <strong>{scheduleSummary.count}</strong> schedule item{scheduleSummary.count === 1 ? "" : "s"} and <strong>{counts.totalTrash}</strong> notification{counts.totalTrash === 1 ? "" : "s"} from Trash?
            </p>
            <p className="mt-2 text-text-muted">This permanently removes both trash stores. Active inbox notifications will not be changed. This cannot be undone.</p>
          </>
        )}
        confirmLabel="Empty trash"
        danger
        onConfirm={() => { void emptyBoth(); }}
        onCancel={() => setConfirmOpen(false)}
      />
    </main>
  );
}
